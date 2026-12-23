// Morning report: built only from what was recorded in the session state.
function morningReport(state) {
    const by = status => state.issues.filter(item => item.status === status);
    const ready = by("pr_ready");
    const failed = by("failed");
    const waiting = state.issues.filter(item => ["queued", "running"].includes(item.status));
    const tests = state.issues.map(item => item.checkpoints.testing).filter(Boolean);
    const gates = state.issues.map(item => item.result && item.result.quality_agent).filter(Boolean);

    return {
        sessionId: state.id,
        status: state.status,
        repo: state.repo,
        startedAt: state.startedAt,
        endedAt: state.endedAt,
        issuesTotal: state.issues.length,
        pullRequests: ready.map(item => ({ issue: item.number, ...item.checkpoints.pr.pull_request })),
        failed: failed.map(item => ({ issue: item.number, step: item.failedStep, reason: item.reason })),
        unfinished: waiting.map(item => item.number),
        testsPassed: tests.reduce((sum, result) => sum + (result.passed || 0), 0),
        qualityPassed: gates.filter(gate => gate.quality_gate === "OK").length,
        qualityFailed: gates.filter(gate => gate.quality_gate !== "OK").length,
        interruptions: state.interruptions,
        error: state.error || null
    };
}

module.exports = morningReport;
