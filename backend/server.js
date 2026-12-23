require("dotenv").config({ quiet: true, path: require("node:path").join(__dirname, ".env") });

const http = require("node:http");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Server } = require("socket.io");
const express = require("express");

const fetchIssues = require("./agents/issueAgent");
const analyzeIssue = require("./agents/analysisAgent");
const codeIssue = require("./agents/codingAgent");
const runTests = require("./agents/testingAgent");
const runQualityAnalysis = require("./agents/qualityAgent");
const createPullRequest = require("./agents/prAgent");
const createReport = require("./agents/reportAgent");
const runOmega = require("./agents/omegaAgent");
const prepareWorkspace = require("./agents/workspace");
const createStore = require("./night/store");
const createNightShift = require("./night/nightShift");

const app = express();
const HOST = process.env.HOST || "127.0.0.1";
const API_KEY = process.env.DEVNIGHT_API_KEY || "";
const LOCAL = ["127.0.0.1", "localhost"];

// Same-origin only; with a local bind, unknown Host names are refused (DNS rebinding).
function allowedRequest(headers) {
    const host = headers.host || "";
    if (LOCAL.includes(HOST) && !LOCAL.includes(host.split(":")[0])) return false;
    if (!headers.origin) return true;
    try {
        return new URL(headers.origin).host === host;
    } catch {
        return false;
    }
}

app.use("/api", (req, res, next) => {
    if (!allowedRequest(req.headers)) return res.status(403).json({ success: false, message: "Request origin not allowed." });
    if (API_KEY && req.get("x-devnight-key") !== API_KEY) {
        return res.status(401).json({ success: false, message: "Missing or wrong DevNight API key." });
    }
    next();
});
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, { allowRequest: (req, done) => done(null, allowedRequest(req.headers)) });
io.use((socket, next) => next(API_KEY && socket.handshake.auth.key !== API_KEY ? new Error("unauthorized") : undefined));

const nightShift = createNightShift({
    store: createStore(process.env.RUNS_DIR || path.join(__dirname, "..", "runs")),
    runOmega,
    agents: {
        fetchIssues, analyzeIssue, codeIssue, runTests, runQualityAnalysis, createPullRequest, prepareWorkspace
    },
    onEvent: (sessionId, event) => io.emit("event", { sessionId, ...event })
});

const onPath = command => {
    try {
        execFileSync(process.platform === "win32" ? "where" : "which", [command], { stdio: "ignore" });
        return true;
    } catch {
        return false;
    }
};

// Says only whether each setting exists. It does not prove that a credential works.
app.get("/api/status", (req, res) => {
    const env = process.env;
    res.json({
        repo: env.GITHUB_OWNER && env.GITHUB_REPO ? `${env.GITHUB_OWNER}/${env.GITHUB_REPO}` : null,
        checks: {
            "GitHub token": Boolean(env.GITHUB_TOKEN),
            "Gemini key": Boolean(env.GEMINI_API_KEY),
            "Tirion CLI": onPath(env.TIRION_CLI_PATH || "tirion"),
            "SonarQube settings": Boolean((env.SONARQUBE_URL || env.SONAR_HOST_URL) && (env.SONARQUBE_TOKEN || env.SONAR_TOKEN)),
            "SonarScanner": onPath("sonar-scanner")
        }
    });
});

app.get("/api/sessions", (req, res) => res.json(nightShift.list()));
app.get("/api/sessions/:id", (req, res) => {
    const session = /^[A-Za-z0-9-]+$/.test(req.params.id) && nightShift.get(req.params.id);
    if (!session) return res.status(404).json({ success: false, message: "Session not found." });
    res.json(session);
});
app.post("/api/sessions", (req, res) => {
    try {
        res.status(201).json({ id: nightShift.start(req.body || {}).id });
    } catch (error) {
        res.status(error.statusCode || 500).json({ success: false, message: error.message });
    }
});
app.post("/api/sessions/stop", (req, res) => res.json({ success: nightShift.stop() }));

app.get("/health", (req, res) => {
    res.send("DevNight Backend is Running 🚀");
});

app.get("/api/issues", async (req, res) => {
    try {
        const issues = await fetchIssues();

        res.json({
            success: true,
            totalIssues: issues.length,
            issues
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message
        });
    }
});

const PORT = Number(process.env.PORT) || 5000;

app.post("/api/analyze", async (req, res) => {
    try {
        const issue = req.body;

        const analysis = await analyzeIssue(issue);

        res.json({
            success: true,
            analysis
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message
        });
    }
});

app.post("/api/code", async (req, res) => {
    try {
        const { issue, analysis } = req.body || {};
        const workspace = await prepareWorkspace();
        try {
            const before = await runOmega.snapshotWorkspace(workspace.root);
            const result = await codeIssue(issue, analysis, workspace.root);
            const diff = runOmega.compareSnapshots(before, await runOmega.snapshotWorkspace(workspace.root));

            res.json({
                success: true,
                message: "Coding task completed.",
                result,
                ...diff
            });
        } finally {
            await workspace.cleanup();
        }
    } catch (error) {
        const statusCode = error.statusCode || 500;
        if (statusCode >= 500) {
            console.error("Coding Agent Error:", error.message);
        }

        res.status(statusCode).json({
            success: false,
            message: error.message || "Unable to complete the coding task."
        });
    }
});

app.post("/api/test", async (req, res) => {
    try {
        const result = await runTests();
        res.json(result);
    } catch (error) {
        console.error("Testing Agent Error:", error.message);
        res.status(500).json({
            success: false,
            test_status: "failed",
            total_tests: null,
            passed: null,
            failed: null,
            error_details: error.message,
            stdout: "",
            stderr: "",
            exit_code: null
        });
    }
});

app.post("/api/quality", async (req, res) => {
    try {
        const result = await runQualityAnalysis();
        res.status(result.success ? 200 : 503).json(result);
    } catch (error) {
        console.error("Quality Agent Error: request failed.");
        res.status(500).json({
            success: false,
            quality_status: "failed",
            bugs: { count: null, issues: [] },
            vulnerabilities: { count: null, issues: [] },
            code_smells: { count: null, issues: [] },
            maintainability_issues: null,
            quality_gate: { status: "NOT_RUN", conditions: [] },
            error_details: "Unable to run the SonarQube quality analysis."
        });
    }
});

app.post("/api/create-pr", async (req, res) => {
    try {
        const result = await createPullRequest(req.body || {});
        res.status(201).json(result);
    } catch (error) {
        const statusCode = error.statusCode || 500;
        console.error("Pull Request Agent Error: request failed.");
        res.status(statusCode).json({
            success: false,
            message: error.statusCode
                ? error.message
                : "Pull request creation failed due to an internal error."
        });
    }
});

app.post("/api/report", async (req, res) => {
    try {
        res.json(createReport(req.body || {}));
    } catch (error) {
        res.status(error.statusCode || 500).json({
            error: error.statusCode
                ? error.message
                : "Unable to generate the execution report."
        });
    }
});

app.post("/api/omega/run", async (req, res) => {
    try {
        const result = await runOmega(req.body || {});
        res.json(result);
    } catch (error) {
        const statusCode = error.statusCode || 500;
        res.status(statusCode).json({
            success: false,
            message: error.statusCode
                ? error.message
                : "Omega workflow failed due to an internal error."
        });
    }
});

app.get("/api/analyze-issues", async (req, res) => {
    try {
        const issues = await fetchIssues();

        const analyzedIssues = [];

        for (const issue of issues) {
            console.log(`Analyzing Issue #${issue.number}`);

            const analysis = await analyzeIssue(issue);

            analyzedIssues.push({
                ...issue,
                analysis
            });
        }

        res.json({
            success: true,
            totalIssues: analyzedIssues.length,
            issues: analyzedIssues
        });

    } catch (error) {
        console.error("Pipeline Error:", error.message);

        res.status(500).json({
            success: false,
            message: error.message
        });
    }
});
app.use(express.static(path.join(__dirname, "..", "frontend", "dist")));

if (require.main === module) {
    if (!LOCAL.includes(HOST) && !API_KEY) {
        console.error("Set DEVNIGHT_API_KEY before listening on a non-local address.");
        process.exit(1);
    }
    server.listen(PORT, HOST, () => {
        console.log(`DevNight Server running on http://${HOST}:${PORT}`);
        if (nightShift.resume()) console.log("Resumed the interrupted night shift.");
    });
}

module.exports = app;
