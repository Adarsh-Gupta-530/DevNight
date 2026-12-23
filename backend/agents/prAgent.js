const axios = require("axios");

const GITHUB_API = "https://api.github.com";
const MAX_CHANGES = 100;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 5 * 1024 * 1024;

function createError(message, statusCode) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function isEnvironmentReference(value) {
    return /^(?:process\.env(?:\.|\[)|import\.meta\.env(?:\.|\[)|env(?:\.|\[)|os\.environ(?:\.|\[)|getenv\()/i
        .test(value);
}

function redactSecrets(value, token) {
    let redacted = value
        .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
        .replace(
            /((?:api[_-]?key|access[_-]?token|token|client[_-]?secret|password)\s*["']?\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
            (match, prefix, secret) => isEnvironmentReference(secret)
                ? match
                : `${prefix}[REDACTED]`
        )
        .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=?/gi, "$1[REDACTED]");
    if (token) redacted = redacted.split(token).join("[REDACTED]");
    return redacted;
}

function containsSecret(value, token) {
    if (token && value.includes(token)) return true;
    if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,})\b/i
        .test(value)) {
        return true;
    }

    const assignment = /(?:api[_-]?key|access[_-]?token|token|client[_-]?secret|password)\s*[:=]\s*["']?([A-Za-z0-9_./+-]{16,})/gi;
    let match;
    while ((match = assignment.exec(value)) !== null) {
        if (!isEnvironmentReference(match[1])) return true;
    }
    return false;
}

function validateInput(payload, token) {
    const issue = payload && payload.issue;
    const analysis = payload && payload.analysis;
    const changes = payload && payload.changes;

    if (!issue || !Number.isInteger(issue.number) || issue.number < 1 ||
        typeof issue.title !== "string" || !issue.title.trim()) {
        throw createError("A GitHub issue with a valid number and title is required.", 400);
    }
    if (issue.description !== undefined && issue.description !== null && typeof issue.description !== "string") {
        throw createError("Issue description must be text.", 400);
    }
    if (!analysis || typeof analysis.summary !== "string" || !analysis.summary.trim()) {
        throw createError("Analysis must include a summary.", 400);
    }
    if (!Array.isArray(changes) || changes.length === 0 || changes.length > MAX_CHANGES) {
        throw createError(`Provide between 1 and ${MAX_CHANGES} changed files.`, 400);
    }

    const seenPaths = new Set();
    let totalBytes = 0;
    for (const change of changes) {
        if (!change || typeof change.path !== "string" ||
            typeof change.content !== "string") {
            throw createError("Each changed file must include a path and text content.", 400);
        }

        const filePath = change.path.replace(/\\/g, "/");
        const segments = filePath.split("/");
        if (!filePath || filePath.startsWith("/") ||
            filePath.includes(":") ||
            segments.some(segment => !segment || segment === "." || segment === "..") ||
            segments.some(segment =>
                segment.toLowerCase() === ".git" ||
                segment.toLowerCase() === "node_modules" ||
                /^\.env(?:\.|$)/i.test(segment)
            )) {
            throw createError("Changed file paths must be safe, relative project paths.", 400);
        }
        if (seenPaths.has(filePath)) {
            throw createError(`The changed file path "${filePath}" was provided more than once.`, 400);
        }
        seenPaths.add(filePath);

        if (containsSecret(filePath, token)) {
            throw createError("A changed file path appears to contain a secret and was not uploaded.", 400);
        }
        const fileBytes = Buffer.byteLength(change.content, "utf8");
        totalBytes += fileBytes;
        if (fileBytes > MAX_FILE_BYTES || totalBytes > MAX_TOTAL_BYTES) {
            throw createError("Changed file content exceeds the supported size limit.", 413);
        }
        if (containsSecret(change.content, token)) {
            throw createError("A changed file appears to contain a secret and was not uploaded.", 400);
        }
    }

    const description = issue.description || issue.body || "";
    if (typeof description !== "string") {
        throw createError("Issue description must be text.", 400);
    }

    return {
        issue,
        analysis,
        description,
        changes: changes.map(change => ({
            path: change.path.replace(/\\/g, "/"),
            content: change.content
        }))
    };
}

function githubClient() {
    const owner = process.env.GITHUB_OWNER;
    const repo = process.env.GITHUB_REPO;
    const token = process.env.GITHUB_TOKEN;
    if (!owner || !repo || !token) {
        throw createError(
            "GitHub is not configured. Set GITHUB_OWNER, GITHUB_REPO, and GITHUB_TOKEN.",
            503
        );
    }
    if (!/^[A-Za-z0-9-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo)) {
        throw createError("GitHub owner or repository configuration is invalid.", 503);
    }

    return {
        owner,
        repo,
        token,
        api: axios.create({
            baseURL: GITHUB_API,
            timeout: 20000,
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28"
            }
        })
    };
}

function repositoryPath(owner, repo) {
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

function encodeRef(ref) {
    return ref.split("/").map(encodeURIComponent).join("/");
}

function githubError(error, operation) {
    if (error.statusCode) return error;
    const status = error.response && error.response.status;

    if (status === 401) {
        return createError("GitHub rejected the configured token.", 401);
    }
    if (status === 403) {
        return createError("GitHub denied access or the API rate limit was reached.", 403);
    }
    if (status === 404) {
        return createError("GitHub could not find the repository, default branch, or requested resource.", 404);
    }
    if (status === 409 || (status === 422 && operation === "branch creation")) {
        return createError("The pull request branch already exists or could not be created.", 409);
    }
    if (status) {
        return createError(`GitHub ${operation} failed with HTTP ${status}.`, 502);
    }
    if (["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNABORTED"].includes(error.code)) {
        return createError("Unable to connect to the GitHub API.", 502);
    }
    return createError(`GitHub ${operation} failed.`, 502);
}

async function request(operation, callback) {
    try {
        return await callback();
    } catch (error) {
        throw githubError(error, operation);
    }
}

function buildPullRequestBody(issue, description, analysisSummary, token) {
    return [
        `## Issue #${issue.number}: ${redactSecrets(issue.title.trim(), token)}`,
        "",
        redactSecrets(description.trim(), token) || "No issue description provided.",
        "",
        "## Analysis summary",
        "",
        redactSecrets(analysisSummary.trim(), token)
    ].join("\n");
}

async function createPullRequest(payload) {
    try {
        const githubToken = process.env.GITHUB_TOKEN || "";
        const { issue, analysis, description, changes } = validateInput(payload, githubToken);
        const { owner, repo, api } = githubClient();
        const repoPath = repositoryPath(owner, repo);

        const repositoryResponse = await request("repository lookup", () =>
            api.get(repoPath)
        );
        const defaultBranch = repositoryResponse.data && repositoryResponse.data.default_branch;
        if (!defaultBranch || typeof defaultBranch !== "string") {
            throw createError("GitHub did not return a repository default branch.", 502);
        }

        const branch = `devnight/issue-${issue.number}`;
        if (branch === defaultBranch) {
            throw createError("Refusing to create a pull request branch matching the default branch.", 400);
        }
        const branchRefPath = `${repoPath}/git/ref/heads/${encodeRef(branch)}`;

        // A branch left by an interrupted run is reused only if it holds exactly these changes.
        let existingSha = null;
        try {
            const existing = await api.get(branchRefPath);
            existingSha = existing.data && existing.data.object && existing.data.object.sha;
            if (!existingSha) throw createError(`Branch "${branch}" already exists.`, 409);
        } catch (error) {
            if (error.statusCode) throw error;
            if (error.response && error.response.status === 409) {
                throw createError("The repository is empty. Push an initial commit first.", 409);
            }
            if (!error.response || error.response.status !== 404) {
                throw githubError(error, "branch lookup");
            }
        }

        // Commit on top of the commit that was actually tested, when the caller provides it.
        let baseCommitSha = payload.baseSha;
        if (!baseCommitSha) {
            const baseRefResponse = await request("default branch lookup", () =>
                api.get(`${repoPath}/git/ref/heads/${encodeRef(defaultBranch)}`)
            );
            baseCommitSha = baseRefResponse.data &&
                baseRefResponse.data.object && baseRefResponse.data.object.sha;
        }
        if (!baseCommitSha) {
            throw createError("GitHub did not return the default branch commit.", 502);
        }

        const baseCommitResponse = await request("base commit lookup", () =>
            api.get(`${repoPath}/git/commits/${encodeURIComponent(baseCommitSha)}`)
        );
        const baseTreeSha = baseCommitResponse.data &&
            baseCommitResponse.data.tree && baseCommitResponse.data.tree.sha;
        if (!baseTreeSha) {
            throw createError("GitHub did not return the default branch tree.", 502);
        }

        const tree = [];
        for (const change of changes) {
            const blobResponse = await request("file upload", () =>
                api.post(`${repoPath}/git/blobs`, {
                    content: Buffer.from(change.content, "utf8").toString("base64"),
                    encoding: "base64"
                })
            );
            const blobSha = blobResponse.data && blobResponse.data.sha;
            if (!blobSha) {
                throw createError("GitHub did not confirm upload of a changed file.", 502);
            }
            tree.push({
                path: change.path,
                mode: "100644",
                type: "blob",
                sha: blobSha
            });
        }

        const treeResponse = await request("tree creation", () =>
            api.post(`${repoPath}/git/trees`, {
                base_tree: baseTreeSha,
                tree
            })
        );
        const treeSha = treeResponse.data && treeResponse.data.sha;
        if (!treeSha) {
            throw createError("GitHub did not confirm creation of the code tree.", 502);
        }

        let commitSha = existingSha;
        if (existingSha) {
            const existingCommit = await request("existing branch lookup", () =>
                api.get(`${repoPath}/git/commits/${encodeURIComponent(existingSha)}`)
            );
            if (!existingCommit.data.tree || existingCommit.data.tree.sha !== treeSha) {
                throw createError(`Branch "${branch}" already exists with different changes.`, 409);
            }
            const open = await request("pull request lookup", () =>
                api.get(`${repoPath}/pulls`, { params: { head: `${owner}:${branch}`, state: "open" } })
            );
            const found = Array.isArray(open.data) && open.data[0];
            if (found) {
                return {
                    success: true,
                    branch,
                    base: defaultBranch,
                    commit: existingSha,
                    pull_request: {
                        number: found.number,
                        title: redactSecrets(found.title || "", githubToken),
                        url: redactSecrets(found.html_url, githubToken)
                    }
                };
            }
        } else {
            const commitResponse = await request("commit creation", () =>
                api.post(`${repoPath}/git/commits`, {
                    message: `DevNight: implement issue #${issue.number}`,
                    tree: treeSha,
                    parents: [baseCommitSha]
                })
            );
            commitSha = commitResponse.data && commitResponse.data.sha;
            if (!commitSha) {
                throw createError("GitHub did not confirm creation of the code commit.", 502);
            }
            // The branch is created only once the commit exists, so a failure leaves no half-made branch.
            const branchResponse = await request("branch creation", () =>
                api.post(`${repoPath}/git/refs`, { ref: `refs/heads/${branch}`, sha: commitSha })
            );
            if (!branchResponse.data || branchResponse.data.ref !== `refs/heads/${branch}`) {
                throw createError("GitHub did not confirm creation of the pull request branch.", 502);
            }
        }

        const pullTitle = `Issue #${issue.number}: ${redactSecrets(issue.title.trim(), githubToken)}`.slice(0, 256);
        const pullResponse = await request("pull request creation", () =>
            api.post(`${repoPath}/pulls`, {
                title: pullTitle,
                head: branch,
                base: defaultBranch,
                body: buildPullRequestBody(issue, description, analysis.summary, githubToken)
            })
        );
        const pullRequest = pullResponse.data;
        if (pullResponse.status !== 201 || !pullRequest ||
            !Number.isInteger(pullRequest.number) ||
            typeof pullRequest.html_url !== "string" ||
            !pullRequest.html_url ||
            pullRequest.state !== "open" ||
            !pullRequest.head || pullRequest.head.ref !== branch ||
            !pullRequest.base || pullRequest.base.ref !== defaultBranch) {
            throw createError("GitHub did not confirm creation of the pull request.", 502);
        }

        return {
            success: true,
            branch,
            base: defaultBranch,
            commit: commitSha,
            pull_request: {
                number: pullRequest.number,
                title: redactSecrets(pullRequest.title || pullTitle, githubToken),
                url: redactSecrets(pullRequest.html_url, githubToken)
            }
        };
    } catch (error) {
        if (error.statusCode) throw error;
        throw createError("Pull request creation failed due to an internal error.", 500);
    }
}

module.exports = createPullRequest;
