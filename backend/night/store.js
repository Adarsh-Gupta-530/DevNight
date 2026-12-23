// Crash-safe session storage: runs/<sessionId>/state.json (checkpoints) and events.log.
const fs = require("node:fs");
const path = require("node:path");

// Windows: OneDrive or antivirus can briefly lock a file, so retry the rename.
function renameWithRetry(from, to) {
    for (let attempt = 1; ; attempt++) {
        try {
            return fs.renameSync(from, to);
        } catch (error) {
            if (attempt >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(attempt * 50, 500));
        }
    }
}

function createStore(runsDir) {
    const dir = id => {
        if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error("Invalid session id.");
        return path.join(runsDir, id);
    };
    return {
        save(state) {
            fs.mkdirSync(dir(state.id), { recursive: true });
            const file = path.join(dir(state.id), "state.json");
            const handle = fs.openSync(`${file}.tmp`, "w");
            fs.writeFileSync(handle, JSON.stringify(state, null, 2));
            fs.fsyncSync(handle);
            fs.closeSync(handle);
            renameWithRetry(`${file}.tmp`, file); // atomic: a kill leaves the old or the new file, never half
        },
        load(id) {
            try {
                return JSON.parse(fs.readFileSync(path.join(dir(id), "state.json"), "utf8"));
            } catch {
                return null;
            }
        },
        list() {
            if (!fs.existsSync(runsDir)) return [];
            return fs.readdirSync(runsDir).filter(id => /^[A-Za-z0-9-]+$/.test(id))
                .map(id => this.load(id)).filter(Boolean)
                .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
        },
        log(id, event) {
            fs.mkdirSync(dir(id), { recursive: true });
            fs.appendFileSync(path.join(dir(id), "events.log"), `${JSON.stringify(event)}\n`);
        },
        events(id, limit = 200) {
            try {
                return fs.readFileSync(path.join(dir(id), "events.log"), "utf8").split("\n")
                    .filter(Boolean).slice(-limit).flatMap(line => {
                        try { return [JSON.parse(line)]; } catch { return []; }
                    });
            } catch {
                return [];
            }
        }
    };
}

module.exports = createStore;