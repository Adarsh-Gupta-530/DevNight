const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const morningReport = require("./report");

const STEPS = ["fetch", "analysis", "coding", "testing", "quality", "pr"];
const MAX_INTERRUPTIONS = 3;

async function applyChanges(root, saved) {
    const inside = relative => {
        const target = path.resolve(root, relative);
        if (!target.startsWith(path.resolve(root) + path.sep)) throw new Error("Unsafe checkpoint path.");
        return target;
    };
    for (const change of saved.changes) {
        await fs.mkdir(path.dirname(inside(change.path)), { recursive: true });
        await fs.writeFile(inside(change.path), change.content);
    }
    for (const file of saved.deleted) await fs.rm(inside(file), { force: true });
}

function createNightShift({ store, agents, runOmega, onEvent = () => {}, pollMs = 5 * 60 * 1000 }) {
    let active = null; // { state, stop, wake, done }
    const stamp = () => new Date().toISOString();
    const repoName = () => `${process.env.GITHUB_OWNER || "?"}/${process.env.GITHUB_REPO || "?"}`;

    function record(state, message, extra) {
        const event = { time: stamp(), message, ...extra };
        state.heartbeatAt = event.time;
        store.save(state);
        store.log(state.id, event);
        onEvent(state.id, event);
    }

    // Wraps each agent so finished steps are saved, and skipped when the session resumes.
    function checkpointed(state, item, signal) {
        const saved = item.checkpoints;
        const step = async (name, run, keep) => {
            item.step = STEPS.indexOf(name) + 1;
            if (saved[name]) {
                record(state, `Issue #${item.number}: ${name} restored from checkpoint`, { issue: item.number });
                return saved[name];
            }
            record(state, `Issue #${item.number}: ${name} started (step ${item.step} of ${STEPS.length})`, { issue: item.number });
            const result = await run();
            if (keep(result)) saved[name] = result;
            record(state, `Issue #${item.number}: ${name} finished`, { issue: item.number });
            return result;
        };
        return {
            fetchIssues: agents.fetchIssues,
            analyzeIssue: issue => step("analysis", () => agents.analyzeIssue(issue), Boolean),
            prepareWorkspace: async () => {
                const workspace = await agents.prepareWorkspace({ baseSha: saved.baseSha });
                saved.baseSha = workspace.baseSha;
                store.save(state);
                return workspace;
            },
            codeIssue: async (issue, analysis, root) => {
                item.step = 3;
                if (saved.coding) {
                    await applyChanges(root, saved.coding);
                    record(state, `Issue #${item.number}: coding restored from checkpoint`, { issue: item.number });
                    return saved.coding.output;
                }
                record(state, `Issue #${item.number}: coding started (step 3 of 6)`, { issue: item.number });
                return agents.codeIssue(issue, analysis, root, { signal });
            },
            onCheckpoint: async (name, data) => {
                saved[name] = data;
                record(state, `Issue #${item.number}: ${name} saved`, { issue: item.number });
            },
            runTests: root => step("testing", () => agents.runTests(root), result => result && result.success),
            runQualityAnalysis: root => step("quality", () => agents.runQualityAnalysis(root),
                result => result && result.success && result.quality_gate.status === "OK"),
            createPullRequest: payload => step("pr", () => agents.createPullRequest(payload),
                result => result && result.success)
        };
    }

    async function processIssue(state, item, signal) {
        item.status = "running";
        record(state, `Issue #${item.number}: picked up`, { issue: item.number });
        try {
            const result = await runOmega({ issueNumber: item.number }, checkpointed(state, item, signal));
            item.result = result.execution_results;
            if (result.overall_status === "completed") {
                item.status = "pr_ready";
                record(state, `Issue #${item.number}: pull request is ready for review`, { issue: item.number });
                return;
            }
            const failure = result.failed_steps[0] || {};
            Object.assign(item, { status: "failed", failedStep: failure.step, reason: failure.reason });
        } catch (error) {
            Object.assign(item, { status: "failed", failedStep: "workflow", reason: error.message });
        }
        record(state, `Issue #${item.number}: failed at ${item.failedStep}: ${item.reason}`, { issue: item.number });
    }

    async function addIssues(state, wanted) {
        const open = (await agents.fetchIssues()).map(issue => issue.number);
        const numbers = wanted.length ? wanted : open;
        for (const number of numbers) {
            if (!state.issues.some(item => item.number === number)) {
                state.issues.push({ number, status: "queued", step: 1, interrupted: 0, checkpoints: {} });
            }
        }
        state.fetched = true;
        record(state, `${state.issues.length} issue(s) in this session`);
    }

    async function loop(control) {
        const { state } = control;
        const heartbeat = setInterval(() => { state.heartbeatAt = stamp(); store.save(state); }, 10000);
        const expired = () => Date.now() >= Date.parse(state.deadline);
        try {
            if (!state.fetched) await addIssues(state, state.requested);
            while (!control.stop && !expired()) {
                const item = state.issues.find(entry => ["running", "queued"].includes(entry.status));
                if (item) {
                    await processIssue(state, item, control.abortController.signal);
                    continue;
                }
                if (!state.watch) break;
                record(state, "Idle: waiting for new issues");
                await new Promise(resolve => {
                    const timer = setTimeout(resolve, Math.min(pollMs, Date.parse(state.deadline) - Date.now()));
                    control.wake = () => { clearTimeout(timer); resolve(); };
                });
                if (!control.stop && !expired()) {
                    await addIssues(state, state.requested)
                        .catch(error => record(state, `Could not check for issues: ${error.message}`));
                }
            }
            state.status = control.stop ? "stopped" : "completed";
        } catch (error) {
            state.status = "failed";
            state.error = error.message;
        } finally {
            clearInterval(heartbeat);
            state.endedAt = stamp();
            record(state, `Night shift ${state.status}${state.error ? `: ${state.error}` : ""}`);
            active = null;
        }
    }

    function run(state) {
        active = { state, stop: false, wake: null, abortController: new AbortController() };
        active.done = loop(active);
        return active.done;
    }

    return {
        start({ issueNumbers = [], hours = 8, watch = false } = {}) {
            const fail = (message, statusCode) => { throw Object.assign(new Error(message), { statusCode }); };
            if (active) fail("A night shift is already running.", 409);
            if (!Array.isArray(issueNumbers) || !issueNumbers.every(n => Number.isInteger(n) && n > 0)) {
                fail("issueNumbers must be a list of positive integers.", 400);
            }
            if (!(Number(hours) > 0 && Number(hours) <= 24)) fail("hours must be between 0 and 24.", 400);
            const state = {
                id: `${stamp().replace(/\D/g, "").slice(0, 14)}-${randomUUID().slice(0, 8)}`,
                repo: repoName(),
                status: "running",
                startedAt: stamp(),
                deadline: new Date(Date.now() + Number(hours) * 3600000).toISOString(),
                requested: issueNumbers,
                watch: Boolean(watch),
                fetched: false,
                issues: [],
                interruptions: []
            };
            record(state, "Night shift started");
            run(state);
            return state;
        },
        // Called once at server start: continue the session that was cut off.
        resume() {
            const [state, ...older] = store.list().filter(entry => entry.status === "running");
            for (const entry of older) store.save({ ...entry, status: "abandoned" });
            if (!state || active) return null;
            if (state.repo !== repoName()) {
                state.status = "failed";
                state.error = `Configured repository changed from ${state.repo}; not resumed.`;
                record(state, state.error);
                return null;
            }
            const item = state.issues.find(entry => entry.status === "running");
            const gap = { stoppedAt: state.heartbeatAt, resumedAt: stamp(), issue: item ? item.number : null, step: item ? item.step : 1 };
            state.interruptions.push(gap);
            if (item && ++item.interrupted >= MAX_INTERRUPTIONS) {
                Object.assign(item, { status: "failed", failedStep: STEPS[item.step - 1], reason: `Interrupted ${MAX_INTERRUPTIONS} times.` });
            }
            record(state, `Process had stopped. Picked up again from step ${gap.step} of ${STEPS.length}`);
            run(state);
            return state;
        },
        stop() {
            if (!active) return false;
            active.stop = true;
            if (active.abortController) active.abortController.abort();
            if (active.wake) active.wake();
            record(active.state, "Stop requested; cancelling current task");
            return true;
        },
        idle: () => (active ? active.done : Promise.resolve()),
        list: () => store.list().map(({ id, status, startedAt, endedAt, repo }) => ({ id, status, startedAt, endedAt, repo })),
        get(id) {
            const state = store.load(id);
            if (!state) return null;
            return {
                id: state.id,
                status: state.status,
                issues: state.issues.map(({ number, status, step, failedStep, reason, checkpoints }) =>
                    ({ number, status, step, failedStep, reason, done: Object.keys(checkpoints) })),
                events: store.events(id),
                report: morningReport(state)
            };
        }
    };
}

module.exports = createNightShift;
