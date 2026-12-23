const assert = require("node:assert/strict");
const test = require("node:test");
const runOmega = require("./omegaAgent");

const issue = {
    number: 42,
    title: "Add a focused feature",
    description: "Implement the requested feature."
};

const analysis = {
    summary: "Implement the issue safely.",
    priority: "Medium",
    difficulty: "Easy",
    suggested_solution: "Update the relevant module.",
    implementation_steps: ["Update the module", "Verify the behavior"],
    coding_instructions: "Keep the change focused."
};

function successfulDependencies(calls) {
    let snapshotCount = 0;
    return {
        fetchIssues: async () => {
            calls.push("issues");
            return [issue];
        },
        analyzeIssue: async selectedIssue => {
            calls.push("analysis");
            assert.equal(selectedIssue.number, issue.number);
            return analysis;
        },
        codeIssue: async (selectedIssue, selectedAnalysis) => {
            calls.push("coding");
            assert.equal(selectedIssue.number, issue.number);
            assert.equal(selectedAnalysis, analysis);
            return "Updated one file.";
        },
        prepareWorkspace: async () => ({ root: "mock-workspace", baseSha: "base", cleanup: async () => {} }),
        snapshotWorkspace: async () => {
            snapshotCount++;
            return new Map([[
                "agents/example.js",
                Buffer.from(snapshotCount === 1 ? "before" : "after")
            ]]);
        },
        runTests: async () => {
            calls.push("testing");
            return {
                success: true,
                test_status: "passed",
                total_tests: 2,
                passed: 2,
                failed: 0,
                exit_code: 0
            };
        },
        runQualityAnalysis: async () => {
            calls.push("quality");
            return {
                success: true,
                quality_status: "completed",
                bugs: { count: 0 },
                vulnerabilities: { count: 0 },
                code_smells: { count: 0 },
                maintainability_issues: 0,
                quality_gate: { status: "OK" }
            };
        },
        createPullRequest: async payload => {
            calls.push("pr");
            assert.deepEqual(payload.changes, [{
                path: "agents/example.js",
                content: "after"
            }]);
            return {
                success: true,
                branch: "devnight/issue-42",
                base: "main",
                commit: "abc123",
                pull_request: {
                    number: 17,
                    title: "Issue #42: Add a focused feature",
                    url: "https://github.com/example/project/pull/17"
                }
            };
        }
    };
}

test("runs agents in order and invokes the mocked PR Agent only after passing gates", async () => {
    const calls = [];
    const result = await runOmega(
        { issueNumber: issue.number },
        successfulDependencies(calls)
    );

    assert.deepEqual(calls, [
        "issues",
        "analysis",
        "coding",
        "testing",
        "quality",
        "pr"
    ]);
    assert.equal(result.overall_status, "completed");
    assert.ok(result.execution_id);
    assert.deepEqual(Object.values(result.agent_statuses), Array(7).fill("succeeded"));
    assert.equal(result.execution_results.pr_agent.pull_request.number, 17);
    assert.equal(result.final_report.report_status, "generated");
    assert.equal(result.final_report.summary.tests.passed, 2);
});

test("does not run quality analysis or create a PR when tests fail", async () => {
    const calls = [];
    const dependencies = successfulDependencies(calls);
    dependencies.runTests = async () => {
        calls.push("testing");
        return {
            success: false,
            test_status: "failed",
            total_tests: 1,
            passed: 0,
            failed: 1,
            exit_code: 1,
            error_details: "One test failed."
        };
    };

    const result = await runOmega(
        { issueNumber: issue.number },
        dependencies
    );

    assert.deepEqual(calls, ["issues", "analysis", "coding", "testing"]);
    assert.equal(result.overall_status, "failed");
    assert.equal(result.agent_statuses.testing_agent, "failed");
    assert.equal(result.agent_statuses.quality_agent, "skipped");
    assert.equal(result.agent_statuses.pr_agent, "skipped");
    assert.equal(result.execution_results.pr_agent, null);
    assert.equal(result.failed_steps[0].step, "testing_agent");
    assert.equal(result.final_report.report_status, "generated");
});

test("does not create a PR when the quality gate fails", async () => {
    const calls = [];
    const dependencies = successfulDependencies(calls);
    dependencies.runQualityAnalysis = async () => {
        calls.push("quality");
        return {
            success: true,
            quality_status: "completed",
            bugs: { count: 0 },
            vulnerabilities: { count: 1 },
            code_smells: { count: 0 },
            maintainability_issues: 0,
            quality_gate: { status: "ERROR" }
        };
    };

    const result = await runOmega(
        { issueNumber: issue.number },
        dependencies
    );

    assert.deepEqual(calls, [
        "issues",
        "analysis",
        "coding",
        "testing",
        "quality"
    ]);
    assert.equal(result.overall_status, "failed");
    assert.equal(result.agent_statuses.quality_agent, "failed");
    assert.equal(result.agent_statuses.pr_agent, "skipped");
    assert.equal(result.execution_results.pr_agent, null);
    assert.match(result.failed_steps[0].reason, /quality gate status is ERROR/i);
});

test("skips dependent agents when the requested issue is not open", async () => {
    const calls = [];
    const dependencies = successfulDependencies(calls);
    dependencies.fetchIssues = async () => {
        calls.push("issues");
        return [];
    };

    const result = await runOmega(
        { issueNumber: issue.number },
        dependencies
    );

    assert.deepEqual(calls, ["issues"]);
    assert.equal(result.overall_status, "failed");
    assert.equal(result.agent_statuses.issue_agent, "succeeded");
    assert.equal(result.agent_statuses.analysis_agent, "skipped");
    assert.deepEqual(Object.keys(result.agent_statuses).length, 7);
    assert.equal(result.failed_steps[0].step, "issue_selection");
    assert.equal(result.final_report.report_status, "generated");
});

test("does not create a PR for deletions the PR Agent cannot represent", async () => {
    const calls = [];
    const dependencies = successfulDependencies(calls);
    let snapshotCount = 0;
    dependencies.snapshotWorkspace = async () => {
        snapshotCount++;
        return snapshotCount === 1
            ? new Map([["agents/example.js", Buffer.from("before")]])
            : new Map();
    };
    dependencies.createPullRequest = async () => {
        calls.push("pr");
        throw new Error("PR Agent should not be called for deletions.");
    };

    const result = await runOmega(
        { issueNumber: issue.number },
        dependencies
    );

    assert.deepEqual(calls, [
        "issues",
        "analysis",
        "coding",
        "testing",
        "quality"
    ]);
    assert.equal(result.agent_statuses.coding_agent, "succeeded");
    assert.equal(result.agent_statuses.pr_agent, "failed");
    assert.deepEqual(
        result.execution_results.coding_agent.deleted_files,
        ["agents/example.js"]
    );
    assert.equal(result.execution_results.pr_agent.pull_request, null);
});
