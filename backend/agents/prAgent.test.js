const assert = require("node:assert/strict");
const test = require("node:test");
const axios = require("axios");
const createPullRequest = require("./prAgent");

const payload = {
    issue: { number: 1, title: "Fix add", description: null },
    analysis: { summary: "Fix it" },
    changes: [{ path: "calculator.js", content: "fixed" }],
    baseSha: "base"
};

// Fake GitHub: records writes, never touches the network.
function fakeGitHub(t, { branch, openPulls = [] } = {}) {
    const writes = [];
    Object.assign(process.env, { GITHUB_OWNER: "o", GITHUB_REPO: "r", GITHUB_TOKEN: "test-value" });
    t.mock.method(axios, "create", () => ({
        get: async url => {
            if (url.endsWith("/repos/o/r")) return { data: { default_branch: "main" } };
            if (url.includes("/git/ref/")) {
                if (branch) return { data: { object: { sha: "existing" } } };
                throw Object.assign(new Error("404"), { response: { status: 404 } });
            }
            if (url.endsWith("/git/commits/base")) return { data: { tree: { sha: "basetree" } } };
            if (url.endsWith("/git/commits/existing")) return { data: { tree: { sha: branch } } };
            return { data: openPulls };
        },
        post: async (url, body) => {
            const kind = url.split("/").pop();
            writes.push(kind);
            if (kind === "blobs") return { data: { sha: "blob" } };
            if (kind === "trees") return { data: { sha: "newtree" } };
            if (kind === "commits") return { data: { sha: "commit" } };
            if (kind === "refs") return { data: { ref: body.ref } };
            return { status: 201, data: { number: 5, state: "open", html_url: "https://example.invalid/5", head: { ref: body.head }, base: { ref: body.base } } };
        }
    }));
    return writes;
}

test("creates the branch only after the commit exists", async t => {
    const writes = fakeGitHub(t);
    const result = await createPullRequest(payload);
    assert.deepEqual(writes, ["blobs", "trees", "commits", "refs", "pulls"]);
    assert.equal(result.pull_request.number, 5);
});

test("returns the open pull request left by an interrupted run", async t => {
    const writes = fakeGitHub(t, { branch: "newtree", openPulls: [{ number: 7, html_url: "https://example.invalid/7" }] });
    const result = await createPullRequest(payload);
    assert.equal(result.pull_request.number, 7);
    assert.deepEqual(writes, ["blobs", "trees"]);
});

test("does not overwrite a branch with different changes", async t => {
    fakeGitHub(t, { branch: "othertree" });
    await assert.rejects(createPullRequest(payload), /different changes/);
});
