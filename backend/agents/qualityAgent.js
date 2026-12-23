const { existsSync, mkdtempSync, readFileSync, rmSync, statSync } = require("node:fs");
const { spawn } = require("node:child_process");
const os = require("node:os");
const path = require("node:path");
const axios = require("axios");

const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const SCANNER_TIMEOUT_MS = 15 * 60 * 1000;
const ANALYSIS_TIMEOUT_MS = 10 * 60 * 1000;
const ANALYSIS_POLL_INTERVAL_MS = 3000;
const ISSUE_PAGE_SIZE = 500;
const MAX_ISSUES = 10000;
const MAX_ISSUE_DETAILS_PER_TYPE = 100;

function emptyResult() {
    return {
        success: false,
        quality_status: "not_run",
        bugs: { count: null, issues: [] },
        vulnerabilities: { count: null, issues: [] },
        code_smells: { count: null, issues: [] },
        maintainability_issues: null,
        quality_gate: { status: "NOT_RUN", conditions: [] },
        error_details: null
    };
}

function createError(message, qualityStatus) {
    const error = new Error(message);
    error.qualityStatus = qualityStatus || "failed";
    return error;
}

function getConfiguration() {
    const serverUrl = process.env.SONARQUBE_URL || process.env.SONAR_HOST_URL;
    const token = process.env.SONARQUBE_TOKEN || process.env.SONAR_TOKEN;
    const projectKey = process.env.SONARQUBE_PROJECT_KEY || process.env.SONAR_PROJECT_KEY || "DevNight";

    if (!serverUrl || !token) {
        throw createError(
            "SonarQube is not configured. Set SONARQUBE_URL and SONARQUBE_TOKEN.",
            "not_configured"
        );
    }

    let parsedUrl;
    try {
        parsedUrl = new URL(serverUrl);
    } catch {
        throw createError("SONARQUBE_URL must be a valid HTTP or HTTPS URL.", "not_configured");
    }

    if (!["http:", "https:"].includes(parsedUrl.protocol) ||
        parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
        throw createError("SONARQUBE_URL must be a valid HTTP or HTTPS server URL.", "not_configured");
    }

    if (!/^[\w.-]+$/.test(projectKey)) {
        throw createError("SONARQUBE_PROJECT_KEY contains unsupported characters.", "not_configured");
    }

    return {
        serverUrl: parsedUrl.toString().replace(/\/+$/, ""),
        token,
        projectKey,
        organization: process.env.SONAR_ORGANIZATION || ""
    };
}

function scannerEnvironment(serverUrl, token) {
    const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) =>
            !/(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY)$/i.test(name)
        )
    );
    env.SONAR_HOST_URL = serverUrl;
    env.SONAR_TOKEN = token;
    return env;
}

function scannerInvocation(args) {
    if (process.platform !== "win32") {
        return { command: "sonar-scanner", args };
    }

    const commandLine = ["sonar-scanner", ...args.map(argument =>
        /[\s"&|<>^()%]/.test(argument)
            ? `"${argument.replace(/"/g, '""')}"`
            : argument
    )].join(" ");
    return {
        command: "cmd.exe",
        args: ["/d", "/c", commandLine]
    };
}

function safeCoverageEnvironment() {
    return Object.fromEntries(
        Object.entries(process.env).filter(([name]) =>
            !/(?:TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY)$/i.test(name)
        )
    );
}

function generateCoverageReport(root, lcovPath) {
    return new Promise(resolve => {
        let child;
        let settled = false;
        const finish = ok => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve(ok);
        };

        try {
            child = spawn(
                process.execPath,
                [
                    "--test",
                    "--experimental-test-coverage",
                    "--test-reporter=lcov",
                    `--test-reporter-destination=${lcovPath}`
                ],
                {
                    cwd: root,
                    env: safeCoverageEnvironment(),
                    windowsHide: true,
                    stdio: "ignore"
                }
            );
        } catch {
            finish(false);
            return;
        }

        const timeout = setTimeout(() => {
            child.kill();
            finish(false);
        }, 5 * 60 * 1000);

        child.on("error", () => finish(false));
        child.on("close", code => {
            try {
                finish(code === 0 && existsSync(lcovPath) && statSync(lcovPath).size > 0);
            } catch {
                finish(false);
            }
        });
    });
}

function runScanner(configuration, root, lcovPath) {
    const args = [
        `-Dsonar.projectKey=${configuration.projectKey}`,
        `-Dsonar.projectBaseDir=${root}`,
        `-Dsonar.sources=${root === PROJECT_ROOT ? "backend" : "."}`,
        "-Dsonar.exclusions=**/node_modules/**,**/.env,**/.scannerwork/**"
    ];
    if (lcovPath) {
        args.push(`-Dsonar.javascript.lcov.reportPaths=${lcovPath.replace(/\\/g, "/")}`);
    }
    if (configuration.organization) args.push(`-Dsonar.organization=${configuration.organization}`);

    return new Promise(resolve => {
        let child;
        let diagnostics = "";
        let settled = false;
        let timeout;

        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve(result);
        };

        try {
            const invocation = scannerInvocation(args);
            child = spawn(invocation.command, invocation.args, {
                cwd: root,
                env: scannerEnvironment(configuration.serverUrl, configuration.token),
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"]
            });
        } catch {
            finish({
                success: false,
                error_details: "Unable to start SonarScanner. Install the SonarScanner CLI and make it available on PATH."
            });
            return;
        }

        timeout = setTimeout(() => {
            child.kill();
            finish({
                success: false,
                error_details: "SonarScanner exceeded the 900-second timeout."
            });
        }, SCANNER_TIMEOUT_MS);

        const collectDiagnostics = stream => {
            stream.setEncoding("utf8");
            stream.on("data", chunk => {
                diagnostics = `${diagnostics}${chunk}`.slice(-32000);
            });
        };
        collectDiagnostics(child.stdout);
        collectDiagnostics(child.stderr);

        child.on("error", () => {
            finish({
                success: false,
                error_details: "Unable to start SonarScanner. Install the SonarScanner CLI and make it available on PATH."
            });
        });

        child.on("close", code => {
            if (code === 0) {
                finish({ success: true });
                return;
            }

            const isConnectionError = /connection refused|failed to connect|unable to execute.*sonarqube|unknown host|connect timed out/i
                .test(diagnostics);
            finish({
                success: false,
                error_details: isConnectionError
                    ? "SonarScanner could not connect to SonarQube. Check the server URL and availability."
                    : `SonarScanner failed with exit code ${code}.`
            });
        });
    });
}

function readReportTask(reportPath) {
    try {
        const contents = readFileSync(reportPath, "utf8");
        const properties = {};
        for (const line of contents.split(/\r?\n/)) {
            const separator = line.indexOf("=");
            if (separator > 0) {
                properties[line.slice(0, separator)] = line.slice(separator + 1);
            }
        }
        return properties;
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw createError("Unable to read SonarScanner analysis metadata.", "incomplete");
    }
}

function createSonarClient(serverUrl, token) {
    return axios.create({
        baseURL: serverUrl,
        timeout: 15000,
        headers: { Authorization: `Bearer ${token}` }
    });
}

function requestErrorDetails(error, action) {
    const status = error.response && error.response.status;
    if (status === 401 || status === 403) {
        return "SonarQube rejected the configured credentials. Check the token permissions.";
    }
    if (status) {
        return `SonarQube ${action} request failed with HTTP ${status}.`;
    }
    if (["ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "ECONNABORTED"].includes(error.code)) {
        return "Unable to connect to SonarQube. Check the server URL and availability.";
    }
    return `SonarQube ${action} request failed.`;
}

function wait(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

async function waitForAnalysis(client, taskId) {
    const deadline = Date.now() + ANALYSIS_TIMEOUT_MS;

    while (Date.now() < deadline) {
        let response;
        try {
            response = await client.get("/api/ce/task", { params: { id: taskId } });
        } catch (error) {
            throw createError(requestErrorDetails(error, "analysis status"), "incomplete");
        }

        const task = response.data && response.data.task;
        if (!task || typeof task.status !== "string") {
            throw createError("SonarQube returned invalid analysis status data.", "incomplete");
        }
        if (task.status === "SUCCESS") return;
        if (task.status === "FAILED" || task.status === "CANCELED") {
            throw createError(
                `SonarQube background analysis ended with status ${task.status}.`,
                "failed"
            );
        }
        if (task.status !== "PENDING" && task.status !== "IN_PROGRESS") {
            throw createError("SonarQube returned an unsupported analysis status.", "incomplete");
        }

        await wait(ANALYSIS_POLL_INTERVAL_MS);
    }

    throw createError("Timed out waiting for SonarQube background analysis to complete.", "incomplete");
}

function summarizeIssue(issue, projectKey, token) {
    const component = typeof issue.component === "string" ? issue.component : "";
    const redactToken = value => token ? value.split(token).join("[REDACTED]") : value;
    const message = typeof issue.message === "string"
        ? issue.message
            .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,})\b/g, "[REDACTED]")
            .replace(/((?:api[_-]?key|access[_-]?token|token|client[_-]?secret|password)\s*[:=]\s*)[^\s,;]+/gi, "$1[REDACTED]")
            .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=?/gi, "$1[REDACTED]")
        : "";

    return {
        rule: typeof issue.rule === "string" ? redactToken(issue.rule) : null,
        severity: issue.severity || null,
        component: redactToken(component.startsWith(`${projectKey}:`)
            ? component.slice(projectKey.length + 1)
            : component),
        line: Number.isInteger(issue.line) ? issue.line : null,
        message: redactToken(message)
    };
}

async function fetchIssues(client, projectKey, token) {
    const counts = { BUG: 0, VULNERABILITY: 0, CODE_SMELL: 0 };
    const details = { BUG: [], VULNERABILITY: [], CODE_SMELL: [] };
    let page = 1;
    let total = null;
    let received = 0;

    while (total === null || received < total) {
        let response;
        try {
            response = await client.get("/api/issues/search", {
                params: {
                    componentKeys: projectKey,
                    types: "BUG,VULNERABILITY,CODE_SMELL",
                    p: page,
                    ps: ISSUE_PAGE_SIZE
                }
            });
        } catch (error) {
            throw createError(requestErrorDetails(error, "issue search"), "incomplete");
        }

        const data = response.data;
        if (!data || !Array.isArray(data.issues) || !Number.isInteger(data.total)) {
            throw createError("SonarQube returned invalid issue data.", "incomplete");
        }
        if (data.total > MAX_ISSUES) {
            throw createError(
                `SonarQube reported more than ${MAX_ISSUES} issues; the response was not truncated.`,
                "incomplete"
            );
        }

        total = data.total;
        if (data.issues.length === 0 && received < total) {
            throw createError("SonarQube returned an incomplete issue page.", "incomplete");
        }

        for (const issue of data.issues) {
            if (!Object.prototype.hasOwnProperty.call(counts, issue.type)) continue;
            counts[issue.type]++;
            if (details[issue.type].length < MAX_ISSUE_DETAILS_PER_TYPE) {
                details[issue.type].push(summarizeIssue(issue, projectKey, token));
            }
        }

        received += data.issues.length;
        page++;
    }

    return {
        bugs: { count: counts.BUG, issues: details.BUG },
        vulnerabilities: { count: counts.VULNERABILITY, issues: details.VULNERABILITY },
        code_smells: { count: counts.CODE_SMELL, issues: details.CODE_SMELL },
        maintainability_issues: counts.CODE_SMELL
    };
}

async function fetchQualityGate(client, projectKey) {
    let response;
    try {
        response = await client.get("/api/qualitygates/project_status", {
            params: { projectKey }
        });
    } catch (error) {
        throw createError(requestErrorDetails(error, "quality gate"), "incomplete");
    }

    const projectStatus = response.data && response.data.projectStatus;
    if (!projectStatus || typeof projectStatus.status !== "string") {
        throw createError("SonarQube returned invalid quality gate data.", "incomplete");
    }

    return {
        status: projectStatus.status,
        conditions: Array.isArray(projectStatus.conditions)
            ? projectStatus.conditions.map(condition => ({
                metric: condition.metricKey || null,
                status: condition.status || null,
                actual: condition.actualValue || null,
                threshold: condition.errorThreshold || null
            }))
            : []
    };
}

async function runQualityAnalysis(root = PROJECT_ROOT) {
    const result = emptyResult();

    try {
        const configuration = getConfiguration();
        const reportPath = path.join(root, ".scannerwork", "report-task.txt");
        const previousReport = readReportTask(reportPath);
        const coverageDir = mkdtempSync(path.join(os.tmpdir(), "devnight-cov-"));
        const coveragePath = path.join(coverageDir, "lcov.info");
        let scannerResult;
        try {
            const hasCoverage = await generateCoverageReport(root, coveragePath);
            scannerResult = await runScanner(configuration, root, hasCoverage ? coveragePath : null);
        } finally {
            rmSync(coverageDir, { recursive: true, force: true });
        }
        if (!scannerResult.success) {
            result.quality_status = "failed";
            result.error_details = scannerResult.error_details;
            return result;
        }

        const report = readReportTask(reportPath);
        if (!report || !report.ceTaskId || !/^[A-Za-z0-9_-]+$/.test(report.ceTaskId)) {
            throw createError(
                "SonarScanner did not provide valid background analysis metadata.",
                "incomplete"
            );
        }
        if (previousReport && previousReport.ceTaskId === report.ceTaskId) {
            throw createError(
                "SonarScanner did not provide metadata for a new analysis.",
                "incomplete"
            );
        }

        const client = createSonarClient(configuration.serverUrl, configuration.token);
        await waitForAnalysis(client, report.ceTaskId);
        const issues = await fetchIssues(client, configuration.projectKey, configuration.token);
        const qualityGate = await fetchQualityGate(client, configuration.projectKey);

        return {
            success: true,
            quality_status: "completed",
            ...issues,
            quality_gate: qualityGate,
            error_details: null
        };
    } catch (error) {
        return {
            ...result,
            quality_status: error.qualityStatus || "failed",
            error_details: error.qualityStatus
                ? error.message
                : "SonarQube analysis failed due to an internal error."
        };
    }
}

module.exports = runQualityAnalysis;
