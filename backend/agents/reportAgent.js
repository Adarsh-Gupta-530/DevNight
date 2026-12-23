const AGENT_KEYS = [
    "issue_agent",
    "analysis_agent",
    "coding_agent",
    "testing_agent",
    "quality_agent",
    "pr_agent"
];

function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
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

function getAgentResults(payload) {
    if (!isRecord(payload)) return {};
    if (payload.agent_results === undefined) return payload;
    if (!isRecord(payload.agent_results)) {
        const error = new Error("agent_results must be a JSON object.");
        error.statusCode = 400;
        throw error;
    }
    return payload.agent_results;
}

function resultItems(result) {
    if (Array.isArray(result)) return result;
    if (isRecord(result) && Array.isArray(result.results)) return result.results;
    return result === undefined || result === null ? [] : [result];
}

function hasAnalysis(analysis) {
    return isRecord(analysis) &&
        Object.values(analysis).some(value =>
            typeof value === "string" && value.trim().length > 0
        );
}

function countIssues(result) {
    if (Array.isArray(result)) return result.length;
    if (!isRecord(result)) return null;
    if (Array.isArray(result.issues)) return result.issues.length;
    return Number.isInteger(result.totalIssues) && result.totalIssues >= 0
        ? result.totalIssues
        : null;
}

function countAnalyzed(result) {
    if (result === undefined || result === null) return null;
    if (Array.isArray(result)) {
        return result.filter(item =>
            isRecord(item) && hasAnalysis(item.analysis)
        ).length;
    }
    if (!isRecord(result)) return null;
    if (Array.isArray(result.issues)) {
        return result.issues.filter(item =>
            isRecord(item) && hasAnalysis(item.analysis)
        ).length;
    }
    if (hasAnalysis(result.analysis)) return 1;
    if (hasAnalysis(result)) return 1;
    return result.success === false ? 0 : null;
}

function hasCodingResult(item) {
    return isRecord(item) && item.success === true &&
        typeof item.result === "string" && item.result.trim().length > 0;
}

function countCodeChanges(result) {
    if (result === undefined || result === null) return null;
    const items = resultItems(result);
    if (items.length === 0) return 0;
    if (!items.every(item => isRecord(item) && typeof item.success === "boolean")) {
        return null;
    }
    if (items.some(item => item.success === true && !hasCodingResult(item))) {
        return null;
    }
    return items.filter(hasCodingResult).length;
}

function reportedCount(value) {
    if (Number.isInteger(value) && value >= 0) return value;
    if (isRecord(value) && Number.isInteger(value.count) && value.count >= 0) {
        return value.count;
    }
    return null;
}

function testSummary(result) {
    if (!isRecord(result)) {
        return {
            status: "not_provided",
            total: null,
            passed: null,
            failed: null
        };
    }
    return {
        status: typeof result.test_status === "string"
            ? result.test_status
            : result.success === true
                ? "reported"
                : result.success === false
                    ? "failed"
                    : "unknown",
        total: reportedCount(result.total_tests),
        passed: reportedCount(result.passed),
        failed: reportedCount(result.failed)
    };
}

function qualitySummary(result) {
    if (!isRecord(result)) {
        return {
            status: "not_provided",
            bugs: null,
            vulnerabilities: null,
            code_smells: null,
            maintainability_issues: null,
            quality_gate: null
        };
    }
    return {
        status: typeof result.quality_status === "string"
            ? result.quality_status
            : result.success === true
                ? "reported"
                : result.success === false
                    ? "failed"
                    : "unknown",
        bugs: reportedCount(result.bugs),
        vulnerabilities: reportedCount(result.vulnerabilities),
        code_smells: reportedCount(result.code_smells),
        maintainability_issues: reportedCount(result.maintainability_issues),
        quality_gate: isRecord(result.quality_gate) &&
            typeof result.quality_gate.status === "string"
            ? result.quality_gate.status
            : null
    };
}

function confirmedPullRequests(result) {
    if (result === undefined || result === null) return null;
    const requests = [];
    for (const item of resultItems(result)) {
        if (!isConfirmedPullRequest(item)) continue;
        requests.push({
            number: item.pull_request.number,
            title: sanitizeText(item.pull_request.title || ""),
            url: sanitizeText(item.pull_request.url)
        });
    }
    return requests;
}

function isConfirmedPullRequest(item) {
    return isRecord(item) && item.success === true &&
        isRecord(item.pull_request) &&
        Number.isInteger(item.pull_request.number) &&
        typeof item.pull_request.url === "string" &&
        item.pull_request.url.length > 0;
}

function statusForAgent(name, result) {
    if (result === undefined || result === null) return "not_provided";
    if (name === "testing_agent" && isRecord(result) &&
        typeof result.test_status === "string") {
        return result.test_status;
    }
    if (name === "quality_agent" && isRecord(result) &&
        typeof result.quality_status === "string") {
        return result.quality_status;
    }
    if (name === "pr_agent") {
        const items = resultItems(result);
        const confirmedCount = items.filter(isConfirmedPullRequest).length;
        const failures = items.filter(item => isRecord(item) && item.success === false).length;
        if (confirmedCount && failures) return "partial";
        if (confirmedCount) return "completed";
        if (failures) return "failed";
        return "unconfirmed";
    }
    if (Array.isArray(result)) {
        if (result.length === 0) return "no_results";
        const states = result.map(item =>
            isRecord(item) && item.success === true
                ? "completed"
                : isRecord(item) && item.success === false
                    ? "failed"
                    : "results_provided"
        );
        if (states.includes("completed") && states.includes("failed")) return "partial";
        if (states.every(state => state === "completed")) return "completed";
        if (states.every(state => state === "failed")) return "failed";
        return "results_provided";
    }
    if (isRecord(result) && result.success === true) return "completed";
    if (isRecord(result) && result.success === false) return "failed";
    return "results_provided";
}

function failureReason(item) {
    return sanitizeText(item.error_details || item.message) ||
        "The agent reported failure without a reason.";
}

function failedTasks(agentResults) {
    const failures = [];
    for (const agent of AGENT_KEYS) {
        const result = agentResults[agent];
        for (const item of resultItems(result)) {
            if (!isRecord(item)) continue;
            const status = item.test_status || item.quality_status;
            const notRun = status === "not_run" || status === "not_configured";
            const failedStatus = ["failed", "timed_out", "incomplete"].includes(status);
            if (notRun || (!failedStatus && item.success !== false)) continue;

            const failure = {
                agent,
                reason: failureReason(item)
            };
            const issueNumber = item.issue_number || item.issueNumber ||
                (isRecord(item.issue) ? item.issue.number : null);
            if (Number.isInteger(issueNumber)) failure.issue_number = issueNumber;
            failures.push(failure);
        }
    }
    return failures;
}

function createReport(payload) {
    const agentResults = getAgentResults(payload);
    const missingResults = AGENT_KEYS.filter(name =>
        agentResults[name] === undefined || agentResults[name] === null
    );
    const pullRequests = confirmedPullRequests(agentResults.pr_agent);
    const testing = testSummary(agentResults.testing_agent);
    const quality = qualitySummary(agentResults.quality_agent);

    return {
        report_status: "generated",
        coverage_status: missingResults.length ? "partial" : "complete",
        generated_at: new Date().toISOString(),
        summary: {
            total_issues_processed: countIssues(agentResults.issue_agent),
            issues_analyzed: countAnalyzed(agentResults.analysis_agent),
            code_changes_completed: countCodeChanges(agentResults.coding_agent),
            tests: testing,
            code_quality: quality,
            pull_requests_created: pullRequests === null ? null : pullRequests.length
        },
        agent_statuses: Object.fromEntries(AGENT_KEYS.map(name => [
            name,
            statusForAgent(name, agentResults[name])
        ])),
        pull_requests: pullRequests || [],
        failed_tasks: failedTasks(agentResults),
        missing_results: missingResults
    };
}

module.exports = createReport;
