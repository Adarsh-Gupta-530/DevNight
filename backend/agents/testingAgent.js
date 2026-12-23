const { readFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const path = require("node:path");
const safeEnvironment = require("./env");

const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TIMEOUT_MS = 5 * 60 * 1000;

const packageLocations = root => [
    { name: "root", directory: root },
    { name: "backend", directory: path.join(root, "backend") }
];

const SAFE_TEST_SCRIPTS = [
    /^node(?:\.exe)?\s+--test(?:\s+[\w./\\:=@*-]+)*$/i,
    /^(?:jest|mocha|ava|tap)(?:\s+[\w./\\:=@*-]+)*$/i,
    /^vitest\s+run(?:\s+[\w./\\:=@*-]+)*$/i
];

function parseTestCounts(output) {
    let match = output.match(
        /\bTests:\s*(?:(\d+)\s+failed,\s*)?(?:(\d+)\s+passed,\s*)?(\d+)\s+total\b/i
    );
    if (match) {
        return {
            total: Number(match[3]),
            passed: Number(match[2] || 0),
            failed: Number(match[1] || 0)
        };
    }

    match = output.match(/^# tests (\d+)[\s\S]*?^# pass (\d+)[\s\S]*?^# fail (\d+)/m);
    if (match) {
        return {
            total: Number(match[1]),
            passed: Number(match[2]),
            failed: Number(match[3])
        };
    }

    match = output.match(/\b(\d+)\s+passing\b[\s\S]*?\b(\d+)\s+failing\b/i);
    if (match) {
        return {
            total: Number(match[1]) + Number(match[2]),
            passed: Number(match[1]),
            failed: Number(match[2])
        };
    }

    match = output.match(/^\s*Tests?\s+(\d+)\s+passed\b[^\r\n]*(?:\((\d+)\))?/im);
    if (match) {
        const total = Number(match[2] || match[1]);
        return {
            total,
            passed: Number(match[1]),
            failed: 0
        };
    }

    match = output.match(/^=+\s*(.*?)\s+in\s+[\d.]+s\s*=+$/m);
    if (match) {
        const passedMatch = match[1].match(/\b(\d+)\s+passed\b/i);
        const failedMatch = match[1].match(/\b(\d+)\s+failed\b/i);
        const passed = Number(passedMatch && passedMatch[1] || 0);
        const failed = Number(failedMatch && failedMatch[1] || 0);
        return { total: passed + failed, passed, failed };
    }

    return null;
}

function readPackage(directory) {
    const packagePath = path.join(directory, "package.json");
    try {
        return JSON.parse(readFileSync(packagePath, "utf8"));
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw new Error(`Unable to read ${path.relative(PROJECT_ROOT, packagePath)}: ${error.message}`);
    }
}

function runTestCommand(directory) {
    const isWindows = process.platform === "win32";
    const command = isWindows ? process.env.ComSpec || "cmd.exe" : "npm";
    const args = isWindows
        ? ["/d", "/s", "/c", "npm.cmd test --ignore-scripts"]
        : ["test", "--ignore-scripts"];

    return new Promise(resolve => {
        let child;
        let stdout = "";
        let stderr = "";
        let outputBytes = 0;
        let settled = false;
        let timeout;

        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            resolve({ stdout, stderr, ...result });
        };

        try {
            child = spawn(command, args, {
                cwd: directory,
                env: safeEnvironment({ CI: "true" }),
                windowsHide: true,
                stdio: ["ignore", "pipe", "pipe"]
            });
        } catch {
            finish({
                test_status: "failed",
                exit_code: null,
                error_details: "Unable to start npm."
            });
            return;
        }

        timeout = setTimeout(() => {
            child.kill();
            finish({
                test_status: "timed_out",
                exit_code: null,
                error_details: `The test command exceeded the ${TIMEOUT_MS / 1000}-second timeout.`
            });
        }, TIMEOUT_MS);

        const collectOutput = (stream, destination) => {
            stream.setEncoding("utf8");
            stream.on("data", chunk => {
                if (settled) return;
                outputBytes += Buffer.byteLength(chunk, "utf8");
                if (outputBytes > MAX_OUTPUT_BYTES) {
                    child.kill();
                    finish({
                        test_status: "failed",
                        exit_code: null,
                        error_details: "Test output exceeded the 1 MB limit."
                    });
                    return;
                }
                if (destination === "stdout") stdout += chunk;
                else stderr += chunk;
            });
        };

        collectOutput(child.stdout, "stdout");
        collectOutput(child.stderr, "stderr");

        child.on("error", () => {
            finish({
                test_status: "failed",
                exit_code: null,
                error_details: "Unable to start npm."
            });
        });

        child.on("close", code => {
            const output = `${stdout}\n${stderr}`;
            const counts = parseTestCounts(output);

            if (code !== 0) {
                finish({
                    test_status: "failed",
                    exit_code: code,
                    total_tests: counts && counts.total,
                    passed: counts && counts.passed,
                    failed: counts && counts.failed,
                    error_details: `npm test exited with code ${code}.`
                });
                return;
            }

            if (!counts || counts.total === 0) {
                finish({
                    test_status: "not_run",
                    exit_code: code,
                    total_tests: counts && counts.total,
                    passed: counts && counts.passed,
                    failed: counts && counts.failed,
                    error_details: "The command exited successfully, but its output did not confirm that any tests ran."
                });
                return;
            }

            finish({
                test_status: counts.failed === 0 ? "passed" : "failed",
                exit_code: code,
                total_tests: counts.total,
                passed: counts.passed,
                failed: counts.failed,
                error_details: counts.failed === 0 ? null : `${counts.failed} test(s) failed.`
            });
        });
    });
}

async function runTests(root = PROJECT_ROOT) {
    const results = [];

    for (const location of packageLocations(root)) {
        let packageJson;
        try {
            packageJson = readPackage(location.directory);
        } catch (error) {
            results.push({
                package: location.name,
                test_status: "failed",
                error_details: error.message
            });
            continue;
        }

        if (!packageJson || !packageJson.scripts || !packageJson.scripts.test) {
            results.push({
                package: location.name,
                test_status: "not_run",
                error_details: "No test script is configured."
            });
            continue;
        }

        if (typeof packageJson.scripts.test !== "string") {
            results.push({
                package: location.name,
                command: "npm test",
                test_status: "not_run",
                error_details: "The package test script is not a command string and was not executed."
            });
            continue;
        }

        const testScript = packageJson.scripts.test.trim();
        if (/no test specified/i.test(testScript)) {
            results.push({
                package: location.name,
                command: "npm test",
                test_status: "not_run",
                error_details: "The package test script is a placeholder; no tests were executed."
            });
            continue;
        }

        if (!SAFE_TEST_SCRIPTS.some(pattern => pattern.test(testScript))) {
            results.push({
                package: location.name,
                command: "npm test",
                test_status: "not_run",
                error_details: "The test script is not a recognized safe test-runner command and was not executed."
            });
            continue;
        }

        const result = await runTestCommand(location.directory);
        results.push({
            package: location.name,
            command: "npm test --ignore-scripts",
            ...result
        });
    }

    const executed = results.filter(result => result.exit_code !== undefined);
    const executedStatuses = executed.map(result => result.test_status);
    let testStatus = "not_run";

    if (results.some(result => result.test_status === "failed")) {
        testStatus = "failed";
    } else if (executedStatuses.includes("timed_out")) {
        testStatus = "timed_out";
    } else if (executedStatuses.includes("unknown")) {
        testStatus = "unknown";
    } else if (executedStatuses.includes("passed")) {
        testStatus = "passed";
    }

    const countsAvailable = executed.length > 0 &&
        executed.every(result => Number.isInteger(result.total_tests));
    const outputFor = name => results
        .filter(result => result[name])
        .map(result => `[${result.package}]\n${result[name]}`)
        .join("\n");
    const warnings = results
        .filter(result => result.test_status === "not_run" && result.error_details)
        .map(result => ({
            package: result.package,
            details: result.error_details
        }));
    const errors = results
        .filter(result => result.error_details && result.test_status !== "not_run")
        .map(result => `${result.package}: ${result.error_details}`);
    const exitCodes = executed.map(result => result.exit_code);

    return {
        success: testStatus === "passed",
        test_status: testStatus,
        total_tests: countsAvailable
            ? executed.reduce((total, result) => total + result.total_tests, 0)
            : null,
        passed: countsAvailable
            ? executed.reduce((total, result) => total + result.passed, 0)
            : null,
        failed: countsAvailable
            ? executed.reduce((total, result) => total + result.failed, 0)
            : null,
        error_details: errors.length
            ? errors.join(" ")
            : testStatus === "not_run" && warnings.length
                ? warnings.map(warning => `${warning.package}: ${warning.details}`).join(" ")
                : null,
        warnings,
        stdout: outputFor("stdout"),
        stderr: outputFor("stderr"),
        exit_code: exitCodes.length === 0
            ? null
            : exitCodes.every(code => code === 0)
                ? 0
                : exitCodes.find(code => code !== 0),
        test_runs: results
    };
}

module.exports = runTests;
