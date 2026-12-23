const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const safeEnvironment = require("./env");

const run = promisify(execFile);

// Fresh temporary clone of the target repository, optionally pinned to a commit.
async function prepareWorkspace(options) {
    const { GITHUB_OWNER: owner, GITHUB_REPO: repo, GITHUB_TOKEN: token } = process.env;
    const remote = (options && options.remote) || (owner && repo && `https://github.com/${owner}/${repo}.git`);
    if (!remote) throw new Error("Set GITHUB_OWNER and GITHUB_REPO before creating a workspace.");

    const root = await fs.mkdtemp(path.join(os.tmpdir(), "devnight-ws-"));
    const cleanup = () => fs.rm(root, { recursive: true, force: true });

    // The token goes in through the environment, so it is not saved in .git/config or visible in argv.
    const auth = token && remote.startsWith("https://github.com/") ? {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
        GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`
    } : {};
    const git = async args => (await run("git", args, {
        cwd: root,
        env: safeEnvironment({ ...auth, GIT_TERMINAL_PROMPT: "0" }),
        timeout: 120000
    })).stdout.trim();

    try {
        await git(["init", "-q"]);
        await git(["remote", "add", "origin", remote]);
        await git(["fetch", "-q", "--depth", "1", "origin", (options && options.baseSha) || "HEAD"]);
        await git(["-c", "core.symlinks=false", "checkout", "-q", "--detach", "FETCH_HEAD"]);
        const baseSha = await git(["rev-parse", "HEAD"]);
        await installDependencies(root);
        return { root, baseSha, cleanup };
    } catch (error) {
        await cleanup();
        throw new Error("Unable to clone the repository. Check that it has a commit and the token can read it.");
    }
}

async function installDependencies(root) {
    let manifest;
    try {
        manifest = JSON.parse(await fs.readFile(path.join(root, "package.json"), "utf8"));
    } catch {
        return;
    }
    if (!Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).length) return;
    await run(process.platform === "win32" ? "npm.cmd" : "npm",
        ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock"],
        { cwd: root, env: safeEnvironment(), timeout: 300000, shell: process.platform === "win32" });
}

module.exports = prepareWorkspace;
