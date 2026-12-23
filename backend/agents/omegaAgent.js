const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");

const fetchIssues = require("./issueAgent");
const analyzeIssue = require("./analysisAgent");
const codeIssue = require("./codingAgent");
const runTests = require("./testingAgent");
const runQualityAnalysis = require("./qualityAgent");
const createPullRequest = require("./prAgent");
const createReport = require("./reportAgent");
const prepareWorkspace = require("./workspace");

const MAX_SNAPSHOT_FILES = 2000;
const MAX_SNAPSHOT_BYTES = 50 * 1024 * 1024;
const MAX_RESPONSE_TEXT = 5000;
let runInProgress = false;
let omegaModulesPromise = null;

function loadOmegaModules() {
    if (!omegaModulesPromise) {
        omegaModulesPromise = Promise.all([
            import("@future-agi/omega-sdk"),
            import("@future-agi/omega-core/workflow"),
            import("@future-agi/omega-memory/stores")
        ]).then(([sdk, workflow, memory]) => ({
            createOmega: sdk.createOmega,
            defineTool: sdk.tool,
            AgentWorkflowRunner: workflow.AgentWorkflowRunner,
            InMemoryMemoryStore: memory.InMemoryMemoryStore
        })).catch(error => {
            omegaModulesPromise = null;
            throw error;
        });
    }
    return omegaModulesPromise;
}

async function recordMemory(memoryStore, sessionId, step, status, details) {
    const content = sanitizeText(details ? `${step} ${status}: ${details}` : `${step} ${status}`).slice(0, MAX_RESPONSE_TEXT);
    await memoryStore.put({
        scope: "session",
        sessionId,
        kind: "event",
        content,
        importance: status === "failed" ? 0.9 : 0.6,
        tags: ["devnight", "omega", step, status],
        metadata: { step, status }
    });
}

const DEFAULT_AGENTS = {
    fetchIssues,
    analyzeIssue,
    codeIssue,
    runTests,
    runQualityAnalysis,
    createPullRequest,
    createReport,
    snapshotWorkspace,
    prepareWorkspace
};

function createError(message, statusCode) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function sanitizeText(value) {
    if (typeof value !== "string") return "";
    let sanitized = value
        .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
        .replace(/((?:api[_-]?key|access[_-]?token|token|client[_-]?secret|password)\s*["']?\s*[:=]\s*["']?)[^\s"',;}\]]+/gi, "$1[REDACTED]")
        .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=?/gi, "$1[REDACTED]");
    for (const name of [
        "GITHUB_TOKEN",
        "GEMINI_API_KEY",
        "SONARQUBE_TOKEN",
        "SONAR_TOKEN"
    ]) {
        const secret = process.env[name];
        if (secret) sanitized = sanitized.split(secret).join("[REDACTED]");
    }
    return sanitized;
}

function safeError(error, fallback) {
    if (error && typeof error.message === "string") {
        return sanitizeText(error.message).slice(0, MAX_RESPONSE_TEXT) || fallback;
    }
    return fallback;
}

function safeAnalysis(analysis) {
    return {
        summary: sanitizeText(analysis.summary),
        suggested_solution: sanitizeText(analysis.suggested_solution),
        implementation_steps: analysis.implementation_steps.map(sanitizeText),
        ...(typeof analysis.priority === "string" ? { priority: sanitizeText(analysis.priority) } : {}),
        ...(typeof analysis.difficulty === "string" ? { difficulty: sanitizeText(analysis.difficulty) } : {}),
        ...(typeof analysis.coding_instructions === "string"
            ? { coding_instructions: sanitizeText(analysis.coding_instructions) }
            : {})
    };
}

function sanitizeSnapshotPath(name) {
    return name.toLowerCase() === ".git" ||
        name.toLowerCase() === "node_modules" ||
        name.toLowerCase() === ".scannerwork" ||
        /^\.env(?:\.|$)/i.test(name);
}

async function snapshotWorkspace(root) {
    const snapshot = new Map();
    let totalBytes = 0;

    async function walk(directory, relativeDirectory) {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
            if (sanitizeSnapshotPath(entry.name)) continue;
            if (entry.isSymbolicLink()) {
                throw new Error("Workspace contains a symbolic link that cannot be safely snapshotted.");
            }
            const absolutePath = path.join(directory, entry.name);
            const relativePath = path.join(relativeDirectory, entry.name);

            if (entry.isDirectory()) {
                await walk(absolutePath, relativePath);
                continue;
            }
            if (!entry.isFile()) continue;

            const contents = await fs.readFile(absolutePath);
            totalBytes += contents.length;
            if (snapshot.size >= MAX_SNAPSHOT_FILES || totalBytes > MAX_SNAPSHOT_BYTES) {
                throw new Error("Workspace snapshot exceeded its safety limit.");
            }
            snapshot.set(relativePath.split(path.sep).join("/"), contents);
        }
    }

    await walk(root, "");
    return snapshot;
}

function compareSnapshots(before, after) {
    const changed = [];
    const deleted = [];

    for (const relativePath of before.keys()) {
        if (!after.has(relativePath)) deleted.push(relativePath);
    }
    for (const [relativePath, contents] of after.entries()) {
        const oldContents = before.get(relativePath);
        if (oldContents && oldContents.equals(contents)) continue;
        if (contents.includes(0)) {
            throw new Error(`Changed file "${relativePath}" is binary and cannot be sent to the PR Agent.`);
        }

        const text = contents.toString("utf8");
        if (!Buffer.from(text, "utf8").equals(contents)) {
            throw new Error(`Changed file "${relativePath}" is not valid UTF-8 text.`);
        }
        changed.push({ path: relativePath, content: text });
    }

    return { changes: changed, deleted };
}

function hasValidAnalysis(analysis) {
    return analysis && typeof analysis === "object" &&
        typeof analysis.summary === "string" && analysis.summary.trim() &&
        typeof analysis.suggested_solution === "string" &&
        analysis.suggested_solution.trim() &&
        Array.isArray(analysis.implementation_steps) &&
        analysis.implementation_steps.length > 0 &&
        analysis.implementation_steps.every(step => typeof step === "string" && step.trim());
}

function testsPassed(result) {
    return result && result.success === true &&
        result.test_status === "passed" &&
        Number.isInteger(result.total_tests) && result.total_tests > 0 &&
        Number.isInteger(result.passed) && result.passed === result.total_tests &&
        result.failed === 0 && result.exit_code === 0;
}

function qualityPassed(result) {
    return result && result.success === true &&
        result.quality_status === "completed" &&
        result.quality_gate && result.quality_gate.status === "OK";
}

function confirmedPullRequest(result) {
    return result && result.success === true &&
        result.pull_request &&
        Number.isInteger(result.pull_request.number) &&
        typeof result.pull_request.url === "string" &&
        result.pull_request.url.length > 0;
}

function summarizeTests(result) {
    if (!result) return null;
    return {
        success: result.success === true,
        test_status: result.test_status || "unknown",
        total_tests: Number.isInteger(result.total_tests) ? result.total_tests : null,
        passed: Number.isInteger(result.passed) ? result.passed : null,
        failed: Number.isInteger(result.failed) ? result.failed : null,
        exit_code: Number.isInteger(result.exit_code) ? result.exit_code : null,
        error_details: sanitizeText(result.error_details || ""),
        warnings: Array.isArray(result.warnings)
            ? result.warnings.map(warning => ({
                package: sanitizeText(warning.package || ""),
                details: sanitizeText(warning.details || "")
            }))
            : []
    };
}

function summarizeQuality(result) {
    if (!result) return null;
    const count = value => Number.isInteger(value)
        ? value
        : value && Number.isInteger(value.count)
            ? value.count
            : null;
    return {
        success: result.success === true,
        quality_status: result.quality_status || "unknown",
        bugs: count(result.bugs),
        vulnerabilities: count(result.vulnerabilities),
        code_smells: count(result.code_smells),
        maintainability_issues: count(result.maintainability_issues),
        quality_gate: sanitizeText(
            result.quality_gate && result.quality_gate.status || "unknown"
        ),
        error_details: sanitizeText(result.error_details || "")
    };
}

function markStep(context, name, status, details) {
    if (Object.prototype.hasOwnProperty.call(context.agentStatuses, name)) {
        context.agentStatuses[name] = status;
    }
    const entry = {
        step: name,
        status,
        timestamp: context.now().toISOString()
    };
    if (details) entry.details = sanitizeText(details).slice(0, MAX_RESPONSE_TEXT);
    context.executionLog.push(entry);
}

function failStep(context, name, reason) {
    const safeReason = sanitizeText(reason) || `${name} failed.`;
    context.failedSteps.push({ step: name, reason: safeReason });
    markStep(context, name, "failed", safeReason);
    return safeReason;
}

function skipSteps(context, names, reason) {
    for (const name of names) {
        if (context.agentStatuses[name] === "pending") {
            markStep(context, name, "skipped", reason);
        }
    }
}

function addWorkflowFailures(report, failedSteps, testingResult) {
    if (!Array.isArray(report.failed_tasks)) {
        throw new Error("Report Agent returned an invalid failed_tasks result.");
    }

    for (const failure of failedSteps) {
        if (report.failed_tasks.some(task => task.agent === failure.step)) continue;
        report.failed_tasks.push({
            agent: failure.step,
            reason: failure.reason
        });
    }

    if (report.summary && report.summary.tests &&
        testingResult && testingResult.test_status === "passed" &&
        !testsPassed(testingResult)) {
        report.summary.tests.status = "invalid_output";
        report.summary.tests.error_details =
            "Test Agent reported passed without complete counts and a successful exit code.";
    }
    return report;
}

function initialContext(executionId, now) {
    const names = [
        "issue_agent",
        "analysis_agent",
        "coding_agent",
        "testing_agent",
        "quality_agent",
        "pr_agent",
        "report_agent"
    ];
    return {
        agentStatuses: Object.fromEntries(names.map(name => [name, "pending"])),
        executionLog: [],
        failedSteps: [],
        executionResults: Object.fromEntries(names.map(name => [name, null])),
        agentResults: {},
        executionId,
        now
    };
}

async function runOmega(input, overrides) {
    const request = input && typeof input === "object" ? input : {};
    const issueNumber = request.issueNumber === undefined
        ? request.issue_number
        : request.issueNumber;
    if (!Number.isInteger(issueNumber) || issueNumber < 1) {
        throw createError("A positive issueNumber is required to run the workflow.", 400);
    }
    if (runInProgress) {
        throw createError("Another Omega workflow is already running.", 409);
    }

    runInProgress = true;
    const agents = { ...DEFAULT_AGENTS, ...(overrides || {}) };
    const executionId = randomUUID();
    const context = initialContext(executionId, agents.now || (() => new Date()));
    const { createOmega, defineTool, AgentWorkflowRunner, InMemoryMemoryStore } = await loadOmegaModules();
    const memoryStore = new InMemoryMemoryStore();
    const app = createOmega({ memoryStore });
    let blockReason = "";
    let workspace = null;
    let issues = null;
    let issue = null;
    let analysis = null;
    let beforeSnapshot = null;

    const recordStep = async (name, status, details) => {
        markStep(context, name, status, details);
        await recordMemory(memoryStore, executionId, name, status, details);
    };
    const recordFailure = async (name, reason) => {
        const safeReason = failStep(context, name, reason);
        await recordMemory(memoryStore, executionId, name, "failed", safeReason);
        return safeReason;
    };
    const recordSkips = async (names, reason) => {
        const pending = names.filter(name => context.agentStatuses[name] === "pending");
        skipSteps(context, names, reason);
        for (const name of pending) {
            await recordMemory(memoryStore, executionId, name, "skipped", reason);
        }
    };

    const registerStepTool = (name, description, execute) => {
        app.tools.register(defineTool({
            name,
            description,
            inputSchema: { type: "object", properties: {} },
            execute: async () => {
                await execute();
                return { step: name, status: context.agentStatuses[name] || "done" };
            }
        }));
    };

    try {
        registerStepTool("issue_agent", "Fetch and select the target GitHub issue", async () => {
            await recordStep("issue_agent", "running");
            try {
                issues = await agents.fetchIssues();
                if (!Array.isArray(issues)) throw new Error("Issue Agent returned an invalid result.");
                context.agentResults.issue_agent = {
                    success: true,
                    totalIssues: issues.length,
                    issues: issues.map(entry => ({ number: entry.number }))
                };
                context.executionResults.issue_agent = {
                    total_issues: issues.length
                };
                await recordStep("issue_agent", "succeeded", `${issues.length} open issue(s) detected.`);
            } catch (error) {
                blockReason = await recordFailure(
                    "issue_agent",
                    safeError(error, "Issue detection failed.")
                );
                context.agentResults.issue_agent = {
                    success: false,
                    message: blockReason
                };
                context.executionResults.issue_agent = { error_details: blockReason };
            }

            if (!blockReason) {
                issue = issues.find(candidate => candidate && candidate.number === issueNumber);
                if (!issue) {
                    blockReason = await recordFailure(
                        "issue_selection",
                        `Issue #${issueNumber} was not found among the open issues.`
                    );
                } else {
                    context.executionResults.issue_agent.selected_issue = {
                        number: issue.number,
                        title: sanitizeText(issue.title || ""),
                        url: sanitizeText(issue.url || "")
                    };
                }
            }

            if (blockReason) {
                await recordSkips([
                    "analysis_agent",
                    "coding_agent",
                    "testing_agent",
                    "quality_agent",
                    "pr_agent"
                ], blockReason);
            }
        });

        registerStepTool("analysis_agent", "Analyze the selected GitHub issue", async () => {
            if (blockReason) return;
            await recordStep("analysis_agent", "running");
            try {
                analysis = await agents.analyzeIssue(issue);
                if (!hasValidAnalysis(analysis)) {
                    throw new Error("Analysis Agent returned incomplete analysis.");
                }
                const reportAnalysis = safeAnalysis(analysis);
                context.agentResults.analysis_agent = {
                    success: true,
                    analysis: reportAnalysis
                };
                context.executionResults.analysis_agent = reportAnalysis;
                await recordStep("analysis_agent", "succeeded");
            } catch (error) {
                blockReason = await recordFailure(
                    "analysis_agent",
                    safeError(error, "Issue analysis failed.")
                );
                context.executionResults.analysis_agent = {
                    success: false,
                    error_details: blockReason
                };
                context.agentResults.analysis_agent = {
                    success: false,
                    message: blockReason
                };
                await recordSkips([
                    "coding_agent",
                    "testing_agent",
                    "quality_agent",
                    "pr_agent"
                ], blockReason);
            }
        });

        registerStepTool("workspace_snapshot", "Prepare and snapshot the isolated workspace", async () => {
            if (blockReason) return;
            try {
                workspace = await agents.prepareWorkspace();
                beforeSnapshot = await agents.snapshotWorkspace(workspace.root);
                if (!(beforeSnapshot instanceof Map)) {
                    throw new Error("Workspace snapshot returned an invalid result.");
                }
            } catch (error) {
                blockReason = await recordFailure(
                    "workspace_snapshot",
                    safeError(error, "Unable to safely snapshot the workspace.")
                );
                await recordSkips([
                    "coding_agent",
                    "testing_agent",
                    "quality_agent",
                    "pr_agent"
                ], blockReason);
            }
        });

        registerStepTool("coding_agent", "Apply code changes for the issue in the isolated workspace", async () => {
            if (blockReason) return;
            await recordStep("coding_agent", "running");
            let codingOutput;
            try {
                codingOutput = await agents.codeIssue(issue, analysis, workspace.root);
                if (typeof codingOutput !== "string" || !codingOutput.trim()) {
                    throw new Error("Coding Agent returned no completion result.");
                }

                const afterSnapshot = await agents.snapshotWorkspace(workspace.root);
                if (!(afterSnapshot instanceof Map)) {
                    throw new Error("Workspace snapshot returned an invalid result.");
                }
                const diff = compareSnapshots(beforeSnapshot, afterSnapshot);
                if (diff.changes.length === 0 && diff.deleted.length === 0) {
                    throw new Error("Coding Agent reported completion, but no workspace changes were detected.");
                }

                if (agents.onCheckpoint) {
                    await agents.onCheckpoint("coding", {
                        output: codingOutput,
                        changes: diff.changes,
                        deleted: diff.deleted
                    });
                }

                context.executionResults.coding_agent = {
                    success: true,
                    result: sanitizeText(codingOutput).slice(0, MAX_RESPONSE_TEXT),
                    changed_files: diff.changes.map(change => sanitizeText(change.path)),
                    deleted_files: diff.deleted.map(sanitizeText)
                };
                context.agentResults.coding_agent = {
                    issue_number: issueNumber,
                    success: true,
                    result: "Workspace changes detected."
                };
                context.pendingChanges = diff.changes;
                context.pendingDeletions = diff.deleted;
                await recordStep(
                    "coding_agent",
                    "succeeded",
                    `${diff.changes.length} file(s) changed; ${diff.deleted.length} file(s) deleted.`
                );
            } catch (error) {
                blockReason = await recordFailure(
                    "coding_agent",
                    safeError(error, "Code generation failed.")
                );
                context.executionResults.coding_agent = {
                    success: false,
                    error_details: blockReason
                };
                context.agentResults.coding_agent = {
                    issue_number: issueNumber,
                    success: false,
                    error_details: blockReason
                };
                await recordSkips([
                    "testing_agent",
                    "quality_agent",
                    "pr_agent"
                ], blockReason);
            }
        });

        registerStepTool("testing_agent", "Run automated tests on the updated workspace", async () => {
            if (blockReason) return;
            await recordStep("testing_agent", "running");
            let testing;
            try {
                testing = await agents.runTests(workspace.root);
                context.agentResults.testing_agent = testing;
                context.executionResults.testing_agent = summarizeTests(testing);
                if (!testsPassed(testing)) {
                    blockReason = await recordFailure(
                        "testing_agent",
                        testing && testing.error_details
                            ? testing.error_details
                            : "Tests did not complete successfully with at least one passing test."
                    );
                } else {
                    await recordStep("testing_agent", "succeeded");
                }
            } catch (error) {
                blockReason = await recordFailure(
                    "testing_agent",
                    safeError(error, "Test execution failed.")
                );
                context.agentResults.testing_agent = {
                    success: false,
                    test_status: "failed",
                    error_details: blockReason
                };
                context.executionResults.testing_agent = {
                    success: false,
                    test_status: "failed",
                    total_tests: null,
                    passed: null,
                    failed: null,
                    exit_code: null,
                    error_details: blockReason
                };
            }
            if (blockReason) {
                await recordSkips(["quality_agent", "pr_agent"], blockReason);
            }
        });

        registerStepTool("quality_agent", "Run SonarQube quality analysis and gate checks", async () => {
            if (blockReason) return;
            await recordStep("quality_agent", "running");
            let quality;
            try {
                quality = await agents.runQualityAnalysis(workspace.root);
                context.agentResults.quality_agent = quality;
                context.executionResults.quality_agent = summarizeQuality(quality);
                if (!qualityPassed(quality)) {
                    blockReason = await recordFailure(
                        "quality_agent",
                        quality && quality.quality_gate &&
                            quality.quality_gate.status !== "OK"
                            ? sanitizeText(`Code quality gate status is ${quality.quality_gate.status}. ${(quality.quality_gate.conditions || [])
                                    .filter(c => c.status === "ERROR")
                                    .map(c => `${c.metric}: actual ${c.actual}, limit ${c.threshold}`)
                                    .join("; ")}`.trim())
                            : quality && quality.error_details
                                ? quality.error_details
                                : "Code quality scan did not complete with an OK quality gate."
                    );
                } else {
                    await recordStep("quality_agent", "succeeded");
                }
            } catch (error) {
                blockReason = await recordFailure(
                    "quality_agent",
                    safeError(error, "Code quality analysis failed.")
                );
                context.agentResults.quality_agent = {
                    success: false,
                    quality_status: "failed",
                    error_details: blockReason
                };
                context.executionResults.quality_agent = {
                    success: false,
                    quality_status: "failed",
                    bugs: null,
                    vulnerabilities: null,
                    code_smells: null,
                    maintainability_issues: null,
                    quality_gate: "NOT_RUN",
                    error_details: blockReason
                };
            }
            if (blockReason) await recordSkips(["pr_agent"], blockReason);
        });

        registerStepTool("pr_agent", "Open a pull request after all quality gates pass", async () => {
            if (blockReason) return;
            await recordStep("pr_agent", "running");
            if (context.pendingDeletions && context.pendingDeletions.length > 0) {
                blockReason = await recordFailure(
                    "pr_agent",
                    "The PR Agent cannot commit deleted files; no pull request was created."
                );
                context.agentResults.pr_agent = {
                    success: false,
                    message: blockReason
                };
                context.executionResults.pr_agent = {
                    success: false,
                    error_details: blockReason,
                    pull_request: null
                };
                return;
            }
            try {
                const pullRequest = await agents.createPullRequest({
                    issue,
                    analysis,
                    changes: context.pendingChanges,
                    baseSha: workspace.baseSha
                });
                if (!confirmedPullRequest(pullRequest)) {
                    throw new Error("PR Agent did not confirm pull request creation.");
                }
                context.agentResults.pr_agent = pullRequest;
                context.executionResults.pr_agent = {
                    success: true,
                    branch: sanitizeText(pullRequest.branch || ""),
                    base: sanitizeText(pullRequest.base || ""),
                    commit: sanitizeText(pullRequest.commit || ""),
                    pull_request: {
                        number: pullRequest.pull_request.number,
                        title: sanitizeText(pullRequest.pull_request.title || ""),
                        url: sanitizeText(pullRequest.pull_request.url)
                    }
                };
                await recordStep(
                    "pr_agent",
                    "succeeded",
                    `Pull request #${pullRequest.pull_request.number} confirmed.`
                );
            } catch (error) {
                blockReason = await recordFailure(
                    "pr_agent",
                    safeError(error, "Pull request creation failed.")
                );
                context.agentResults.pr_agent = {
                    success: false,
                    message: blockReason
                };
                context.executionResults.pr_agent = {
                    success: false,
                    error_details: blockReason,
                    pull_request: null
                };
            }
        });

        registerStepTool("report_agent", "Generate the final execution report", async () => {
            await recordStep("report_agent", "running");
            try {
                const report = await agents.createReport(context.agentResults);
                if (!report || report.report_status !== "generated") {
                    throw new Error("Report Agent did not generate an execution report.");
                }
                context.executionResults.report_agent = addWorkflowFailures(
                    report,
                    context.failedSteps,
                    context.agentResults.testing_agent
                );
                await recordStep("report_agent", "succeeded");
            } catch (error) {
                const reason = await recordFailure(
                    "report_agent",
                    safeError(error, "Final execution report generation failed.")
                );
                context.executionResults.report_agent = { error_details: reason };
            }
        });

        const stepOrder = [
            "issue_agent",
            "analysis_agent",
            "workspace_snapshot",
            "coding_agent",
            "testing_agent",
            "quality_agent",
            "pr_agent",
            "report_agent"
        ];
        const workflow = {
            id: "devnight-omega",
            name: "DevNight Omega Workflow",
            version: "1",
            startNodeId: "start",
            nodes: [
                { id: "start", kind: "input" },
                ...stepOrder.map(id => ({
                    id,
                    kind: "tool",
                    config: { tool: id, arguments: {} }
                })),
                { id: "end", kind: "output", config: { outputFrom: "report_agent" } }
            ],
            edges: [
                { id: "e_start", source: "start", target: stepOrder[0], kind: "next" },
                ...stepOrder.slice(0, -1).map((source, index) => ({
                    id: `e_${source}`,
                    source,
                    target: stepOrder[index + 1],
                    kind: "next"
                })),
                { id: "e_end", source: stepOrder[stepOrder.length - 1], target: "end", kind: "next" }
            ]
        };

        const runner = new AgentWorkflowRunner({ runtime: app.runtime, tools: app.tools });
        const workflowRun = await runner.run(workflow, { input: { issueNumber } });
        if (workflowRun.status !== "succeeded") {
            throw createError(`Omega workflow runner ended with status ${workflowRun.status}.`, 500);
        }

        return {
            execution_id: executionId,
            overall_status: context.failedSteps.length ? "failed" : "completed",
            agent_statuses: context.agentStatuses,
            execution_results: context.executionResults,
            failed_steps: context.failedSteps,
            execution_log: context.executionLog,
            final_report: context.executionResults.report_agent
        };
    } finally {
        if (workspace && workspace.cleanup) await workspace.cleanup().catch(() => { });
        runInProgress = false;
    }
}

module.exports = runOmega;
module.exports.snapshotWorkspace = snapshotWorkspace;
module.exports.compareSnapshots = compareSnapshots;