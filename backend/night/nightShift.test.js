const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const createStore = require("./store");
const createNightShift = require("./nightShift");
const runOmega = require("../agents/omegaAgent");

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "devnight-test-"));

function fakeAgents(calls, overrides) {
    const call = (name, value) => async () => { calls.push(name); return value; };
    return {
        fetchIssues: async () => [{ number: 1, title: "Fix add", description: null }],
        analyzeIssue: call("analysis", { summary: "s", suggested_solution: "f", implementation_steps: ["a"] }),
        prepareWorkspace: async () => {
            const root = temp();
            fs.writeFileSync(path.join(root, "calc.js"), "bug");
            return { root, baseSha: "base1", cleanup: async () => fs.rmSync(root, { recursive: true }) };
        },
        codeIssue: async (issue, analysis, root) => {
            calls.push("coding");
            fs.writeFileSync(path.join(root, "calc.js"), "fixed");
            return "done";
        },
        runTests: call("testing", { success: true, test_status: "passed", total_tests: 1, passed: 1, failed: 0, exit_code: 0 }),
        runQualityAnalysis: call("quality", { success: true, quality_status: "completed", quality_gate: { status: "OK" } }),
        createPullRequest: async payload => {
            calls.push(`pr:${payload.changes[0].content}:${payload.baseSha}`);
            return { success: true, pull_request: { number: 2, title: "t", url: "https://example.invalid/2" } };
        },
        ...overrides
    };
}

test("resumes after a kill without repeating finished steps", async () => {
    const store = createStore(temp());
    const first = [];
    let release;
    // Testing never returns: this stands in for the process dying at step 4.
    const dying = createNightShift({ store, runOmega, agents: fakeAgents(first, { runTests: () => new Promise(resolve => { release = resolve; }) }) });
    const { id } = dying.start();
    while (!store.events(id).some(event => event.message.includes("testing started"))) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    const onDisk = store.load(id);
    assert.equal(onDisk.status, "running");
    assert.deepEqual(first, ["analysis", "coding"]);

    // A new process has a fresh module, so load a second copy of Omega (its run lock starts free).
    delete require.cache[require.resolve("../agents/omegaAgent")];
    const second = [];
    const restarted = createNightShift({ store, runOmega: require("../agents/omegaAgent"), agents: fakeAgents(second) });
    restarted.resume();
    await restarted.idle();

    assert.deepEqual(second, ["testing", "quality", "pr:fixed:base1"]);
    const { report } = restarted.get(id);
    assert.equal(report.status, "completed");
    assert.equal(report.interruptions[0].step, 4);
    assert.equal(report.pullRequests.length, 1);
    // Let the abandoned first run finish so its timer is cleared.
    dying.stop();
    release({ success: false });
    await dying.idle();
});
