const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const runOmega = require("./omegaAgent");

let scenario = "success";
let latestCalls = [];

const issue = {
    number: 42,
    title: "Add a focused feature",
    description: "Implement the requested feature.",
    labels: [],
    url: "https://github.invalid/example/project/issues/42"
};

const analysis = {
    summary: "Implement the issue safely.",
    priority: "Medium",
    difficulty: "Easy",
    suggested_solution: "Update the relevant module.",
    implementation_steps: ["Update the module", "Verify the behavior"],
    coding_instructions: "Keep the change focused."
};

function createMockAgents(currentScenario) {
    const calls = [];
    let snapshotCount = 0;
    latestCalls = calls;
    return {
        fetchIssues: async () => {
            calls.push("issue_agent");
            return currentScenario === "issue-not-found" ? [] : [issue];
        },
        analyzeIssue: async receivedIssue => {
            calls.push("analysis_agent");
            assert.equal(receivedIssue.number, issue.number);
            if (currentScenario === "analysis-failure") {
                throw new Error("Mock analysis failure.");
            }
            if (currentScenario === "invalid-analysis-output") {
                return { summary: "Incomplete analysis." };
            }
            return analysis;
        },
        codeIssue: async (receivedIssue, receivedAnalysis) => {
            calls.push("coding_agent");
            assert.equal(receivedIssue.number, issue.number);
            assert.equal(receivedAnalysis, analysis);
            if (currentScenario === "coding-failure") {
                throw new Error("Mock coding failure.");
            }
            return "Mock coding result.";
        },
        prepareWorkspace: async () => ({ root: "mock-workspace", baseSha: "base", cleanup: async () => {} }),
        snapshotWorkspace: async () => {
            snapshotCount++;
            return new Map([[
                "agents/mock-change.js",
                Buffer.from(snapshotCount === 1 ? "before" : "after")
            ]]);
        },
        runTests: async () => {
            calls.push("testing_agent");
            if (currentScenario === "testing-failure") {
                return {
                    success: false,
                    test_status: "failed",
                    total_tests: 1,
                    passed: 0,
                    failed: 1,
                    exit_code: 1,
                    error_details: "Mock test failure."
                };
            }
            if (currentScenario === "testing-not-run") {
                return {
                    success: false,
                    test_status: "not_run",
                    total_tests: null,
                    passed: null,
                    failed: null,
                    exit_code: null,
                    error_details: "No tests were executed."
                };
            }
            if (currentScenario === "invalid-test-output") {
                return { success: true, test_status: "passed" };
            }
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
            calls.push("quality_agent");
            if (currentScenario === "invalid-quality-output") {
                return { success: true, quality_status: "completed" };
            }
            if (currentScenario === "quality-not-configured") {
                return {
                    success: false,
                    quality_status: "not_configured",
                    quality_gate: { status: "NOT_RUN" },
                    error_details: "SonarQube is not configured."
                };
            }
            return {
                success: true,
                quality_status: "completed",
                bugs: { count: 0 },
                vulnerabilities: { count: 0 },
                code_smells: { count: 0 },
                maintainability_issues: 0,
                quality_gate: {
                    status: currentScenario === "quality-gate-failure" ? "ERROR" : "OK"
                }
            };
        },
        createPullRequest: async payload => {
            calls.push("pr_agent");
            assert.equal(payload.issue.number, issue.number);
            assert.equal(payload.analysis, analysis);
            assert.deepEqual(payload.changes, [{
                path: "agents/mock-change.js",
                content: "after"
            }]);
            if (currentScenario === "pr-failure") {
                throw new Error("Mock PR creation failure.");
            }
            if (currentScenario === "unconfirmed-pr-output") {
                return { success: true, pull_request: null };
            }
            return {
                success: true,
                branch: "devnight/issue-42",
                base: "main",
                commit: "mock-commit",
                pull_request: {
                    number: 17,
                    title: "Mock pull request",
                    url: "https://example.invalid/mock/pull/17"
                }
            };
        },
        createReport: async agentResults => {
            calls.push("report_agent");
            if (currentScenario === "report-failure") {
                throw new Error("Mock report generation failure.");
            }
            return require("./reportAgent")(agentResults);
        }
    };
}

const omegaPath = require.resolve("./omegaAgent");
const omegaModule = require.cache[omegaPath];
const originalOmega = omegaModule.exports;
omegaModule.exports = async payload =>
    runOmega(payload, createMockAgents(scenario));
const app = require("../server");
omegaModule.exports = originalOmega;

let server;
let endpoint;

async function postOmega(payload) {
    const body = JSON.stringify(payload);
    return new Promise((resolve, reject) => {
        const request = http.request({
            hostname: "127.0.0.1",
            port: endpoint.port,
            path: "/api/omega/run",
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(body)
            }
        }, response => {
            let output = "";
            response.setEncoding("utf8");
            response.on("data", chunk => { output += chunk; });
            response.on("end", () => {
                try {
                    resolve({
                        statusCode: response.statusCode,
                        body: JSON.parse(output)
                    });
                } catch (error) {
                    reject(error);
                }
            });
        });
        request.on("error", reject);
        request.end(body);
    });
}

test("POST /api/omega/run completes the mocked workflow using existing agent result shapes", async t => {
    server = http.createServer(app);
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    endpoint = server.address();

    await t.test("successful workflow passes agent data in order", async () => {
        scenario = "success";
        const response = await postOmega({ issueNumber: issue.number });

        assert.equal(response.statusCode, 200);
        assert.equal(response.body.overall_status, "completed");
        assert.deepEqual(latestCalls, [
            "issue_agent",
            "analysis_agent",
            "coding_agent",
            "testing_agent",
            "quality_agent",
            "pr_agent",
            "report_agent"
        ]);
        assert.equal(response.body.execution_results.issue_agent.selected_issue.number, 42);
        assert.equal(response.body.execution_results.analysis_agent.summary, analysis.summary);
        assert.deepEqual(
            response.body.execution_results.coding_agent.changed_files,
            ["agents/mock-change.js"]
        );
        assert.equal(response.body.execution_results.testing_agent.passed, 2);
        assert.equal(response.body.execution_results.quality_agent.quality_gate, "OK");
        assert.equal(response.body.execution_results.pr_agent.pull_request.url, "https://example.invalid/mock/pull/17");
        assert.equal(response.body.final_report.summary.total_issues_processed, 1);
        assert.equal(response.body.final_report.summary.issues_analyzed, 1);
        assert.equal(response.body.final_report.summary.code_changes_completed, 1);
        assert.equal(response.body.final_report.summary.tests.status, "passed");
        assert.equal(response.body.final_report.summary.tests.total, 2);
        assert.equal(response.body.final_report.summary.code_quality.vulnerabilities, 0);
        assert.equal(response.body.final_report.summary.code_quality.quality_gate, "OK");
        assert.equal(response.body.final_report.summary.pull_requests_created, 1);
        assert.equal(response.body.agent_statuses.report_agent, "succeeded");
        assert.deepEqual(response.body.final_report.failed_tasks, []);
    });

    await t.test("issue not found skips dependent agents", async () => {
        scenario = "issue-not-found";
        const response = await postOmega({ issueNumber: issue.number });

        assert.equal(response.statusCode, 200);
        assert.equal(response.body.overall_status, "failed");
        assert.deepEqual(latestCalls, ["issue_agent", "report_agent"]);
        assert.equal(response.body.agent_statuses.analysis_agent, "skipped");
        assert.equal(response.body.agent_statuses.pr_agent, "skipped");
        assert.equal(response.body.final_report.summary.total_issues_processed, 0);
        assert.ok(response.body.final_report.failed_tasks.some(item =>
            item.agent === "issue_selection"
        ));
    });

    await t.test("analysis failure stops coding and all downstream agents", async () => {
        scenario = "analysis-failure";
        const response = await postOmega({ issueNumber: issue.number });

        assert.deepEqual(latestCalls, ["issue_agent", "analysis_agent", "report_agent"]);
        assert.equal(response.body.agent_statuses.analysis_agent, "failed");
        assert.equal(response.body.agent_statuses.coding_agent, "skipped");
        assert.ok(response.body.final_report.failed_tasks.some(item =>
            item.agent === "analysis_agent"
        ));
    });

    await t.test("coding failure prevents tests, quality analysis, and PR creation", async () => {
        scenario = "coding-failure";
        const response = await postOmega({ issueNumber: issue.number });

        assert.deepEqual(latestCalls, [
            "issue_agent",
            "analysis_agent",
            "coding_agent",
            "report_agent"
        ]);
        assert.equal(response.body.agent_statuses.coding_agent, "failed");
        assert.equal(response.body.agent_statuses.testing_agent, "skipped");
        assert.equal(response.body.execution_results.pr_agent, null);
    });

    await t.test("test failure prevents quality analysis and PR creation", async () => {
        scenario = "testing-failure";
        const response = await postOmega({ issueNumber: issue.number });

        assert.deepEqual(latestCalls, [
            "issue_agent",
            "analysis_agent",
            "coding_agent",
            "testing_agent",
            "report_agent"
        ]);
        assert.equal(response.body.agent_statuses.testing_agent, "failed");
        assert.equal(response.body.agent_statuses.quality_agent, "skipped");
        assert.equal(response.body.execution_results.pr_agent, null);
        assert.ok(response.body.final_report.failed_tasks.some(item =>
            item.agent === "testing_agent"
        ));
    });

    await t.test("not-run tests block quality analysis and PR creation", async () => {
        scenario = "testing-not-run";
        const response = await postOmega({ issueNumber: issue.number });

        assert.deepEqual(latestCalls, [
            "issue_agent",
            "analysis_agent",
            "coding_agent",
            "testing_agent",
            "report_agent"
        ]);
        assert.equal(response.body.agent_statuses.testing_agent, "failed");
        assert.equal(response.body.agent_statuses.pr_agent, "skipped");
        assert.ok(response.body.final_report.failed_tasks.some(item =>
            item.agent === "testing_agent"
        ));
    });

    await t.test("quality gate failure blocks PR and is included in report failures", async () => {
        scenario = "quality-gate-failure";
        const response = await postOmega({ issueNumber: issue.number });

        assert.deepEqual(latestCalls, [
            "issue_agent",
            "analysis_agent",
            "coding_agent",
            "testing_agent",
            "quality_agent",
            "report_agent"
        ]);
        assert.equal(response.body.agent_statuses.quality_agent, "failed");
        assert.equal(response.body.agent_statuses.pr_agent, "skipped");
        assert.equal(response.body.final_report.summary.code_quality.quality_gate, "ERROR");
        assert.ok(response.body.final_report.failed_tasks.some(item =>
            item.agent === "quality_agent"
        ));
    });

    await t.test("PR failure is reported without claiming a created PR", async () => {
        scenario = "pr-failure";
        const response = await postOmega({ issueNumber: issue.number });

        assert.equal(response.body.agent_statuses.pr_agent, "failed");
        assert.equal(response.body.execution_results.pr_agent.pull_request, null);
        assert.equal(response.body.final_report.summary.pull_requests_created, 0);
        assert.ok(response.body.final_report.failed_tasks.some(item =>
            item.agent === "pr_agent"
        ));
    });

    await t.test("invalid analysis output is treated as an analysis failure", async () => {
        scenario = "invalid-analysis-output";
        const response = await postOmega({ issueNumber: issue.number });

        assert.equal(response.body.agent_statuses.analysis_agent, "failed");
        assert.equal(response.body.agent_statuses.coding_agent, "skipped");
        assert.deepEqual(latestCalls, ["issue_agent", "analysis_agent", "report_agent"]);
    });

    await t.test("incomplete passing-test output cannot pass the test gate", async () => {
        scenario = "invalid-test-output";
        const response = await postOmega({ issueNumber: issue.number });

        assert.equal(response.body.agent_statuses.testing_agent, "failed");
        assert.equal(response.body.agent_statuses.quality_agent, "skipped");
        assert.equal(response.body.agent_statuses.pr_agent, "skipped");
        assert.equal(response.body.final_report.summary.tests.status, "invalid_output");
        assert.ok(response.body.final_report.failed_tasks.some(item =>
            item.agent === "testing_agent"
        ));
    });

    await t.test("incomplete quality output blocks PR creation", async () => {
        scenario = "invalid-quality-output";
        const response = await postOmega({ issueNumber: issue.number });

        assert.equal(response.body.agent_statuses.quality_agent, "failed");
        assert.equal(response.body.agent_statuses.pr_agent, "skipped");
        assert.equal(response.body.execution_results.pr_agent, null);
        assert.ok(response.body.final_report.failed_tasks.some(item =>
            item.agent === "quality_agent"
        ));
    });

    await t.test("unconfigured SonarQube blocks PR creation", async () => {
        scenario = "quality-not-configured";
        const response = await postOmega({ issueNumber: issue.number });

        assert.equal(response.body.agent_statuses.quality_agent, "failed");
        assert.equal(response.body.agent_statuses.pr_agent, "skipped");
        assert.equal(response.body.final_report.summary.code_quality.status, "not_configured");
        assert.ok(response.body.final_report.failed_tasks.some(item =>
            item.agent === "quality_agent"
        ));
    });

    await t.test("unconfirmed PR output is not reported as a created pull request", async () => {
        scenario = "unconfirmed-pr-output";
        const response = await postOmega({ issueNumber: issue.number });

        assert.equal(response.body.agent_statuses.pr_agent, "failed");
        assert.equal(response.body.final_report.summary.pull_requests_created, 0);
        assert.deepEqual(response.body.final_report.pull_requests, []);
    });

    await t.test("report generation failure is returned as a workflow failure", async () => {
        scenario = "report-failure";
        const response = await postOmega({ issueNumber: issue.number });

        assert.equal(response.body.overall_status, "failed");
        assert.equal(response.body.agent_statuses.report_agent, "failed");
        assert.match(response.body.final_report.error_details, /Mock report generation failure/);
    });

    await t.test("invalid API input returns clear JSON without running agents", async () => {
        scenario = "success";
        const response = await postOmega({ issueNumber: "42" });

        assert.equal(response.statusCode, 400);
        assert.equal(response.body.success, false);
        assert.match(response.body.message, /positive issueNumber/i);
        assert.deepEqual(latestCalls, []);
    });
});

test("closes the temporary HTTP server", async () => {
    if (server && server.listening) {
        await new Promise((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
        });
    }
});
