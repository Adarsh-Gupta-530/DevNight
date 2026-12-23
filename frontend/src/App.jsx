import { useCallback, useEffect, useState } from "react";
import { io } from "socket.io-client";
import MorningReport from "./MorningReport.jsx";

const STEPS = ["Fetch", "Analyse", "Code", "Test", "Quality", "PR"];
const readKey = () => {
    try { return localStorage.getItem("devnight-key") || ""; } catch { return ""; }
};
const box = "border border-white/15 p-5";
const input = "border border-white/20 bg-black/30 px-3 py-2 text-sm";

export default function App() {
    const [key, setKey] = useState(readKey);
    const [status, setStatus] = useState(null);
    const [sessions, setSessions] = useState([]);
    const [selected, setSelected] = useState("");
    const [session, setSession] = useState(null);
    const [issues, setIssues] = useState("");
    const [hours, setHours] = useState(8);
    const [watch, setWatch] = useState(false);
    const [error, setError] = useState("");

    const api = useCallback(async (url, options = {}) => {
        const response = await fetch(url, {
            ...options,
            headers: { "Content-Type": "application/json", ...(key ? { "x-devnight-key": key } : {}) }
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.message || `Request failed (${response.status})`);
        return data;
    }, [key]);

    const refresh = useCallback(async () => {
        try {
            const [nextStatus, list] = await Promise.all([api("/api/status"), api("/api/sessions")]);
            setStatus(nextStatus);
            setSessions(list);
            const id = selected || list[0]?.id;
            setSession(id ? await api(`/api/sessions/${id}`) : null);
            setError("");
        } catch (failure) {
            setError(failure.message);
        }
    }, [api, selected]);

    useEffect(() => {
        refresh();
        const socket = io({ auth: { key } });
        socket.on("event", refresh);
        socket.on("connect", refresh);
        const timer = setInterval(refresh, 10000);
        return () => { socket.close(); clearInterval(timer); };
    }, [refresh, key]);

    const post = async (url, body) => {
        try {
            const data = await api(url, { method: "POST", body: JSON.stringify(body || {}) });
            if (data.id) setSelected(data.id);
            await refresh();
        } catch (failure) {
            setError(failure.message);
        }
    };

    const start = event => {
        event.preventDefault();
        const issueNumbers = issues.split(",").map(v => v.trim()).filter(Boolean).map(Number);
        post("/api/sessions", { issueNumbers, hours: Number(hours), watch });
    };

    const saveKey = value => {
        setKey(value);
        try { localStorage.setItem("devnight-key", value); } catch { /* not stored */ }
    };

    return (
        <main className="mx-auto max-w-6xl space-y-6 p-6">
            <header className="flex flex-wrap items-end justify-between gap-3">
                <div>
                    <h1 className="text-3xl font-bold text-white">DevNight</h1>
                    <p>Your AI developer team that works while you sleep.</p>
                </div>
                <input className={input} type="password" placeholder="API key (if set)" value={key} onChange={e => saveKey(e.target.value)} />
            </header>

            {error && <p className="border border-red-500/50 p-3 text-red-400">{error}</p>}

            {status && (
                <section className={box}>
                    <p className="mb-2">Repository: <b className="text-white">{status.repo || "not configured (.env)"}</b></p>
                    <div className="flex flex-wrap gap-4 font-mono text-sm">
                        {Object.entries(status.checks).map(([name, ok]) => (
                            <span key={name} className={ok ? "text-green-400" : "text-red-400"}>{ok ? "●" : "○"} {name}</span>
                        ))}
                    </div>
                    <p className="mt-2 text-xs text-slate-500">A filled dot means the setting or tool is present, not that it has been verified.</p>
                </section>
            )}

            <form onSubmit={start} className={`${box} flex flex-wrap items-center gap-3`}>
                <input className={input} placeholder="Issue numbers, e.g. 1,2 (empty = all)" value={issues} onChange={e => setIssues(e.target.value)} />
                <label>Hours <input className={`${input} w-20`} type="number" min="1" max="24" value={hours} onChange={e => setHours(e.target.value)} /></label>
                <label><input type="checkbox" checked={watch} onChange={e => setWatch(e.target.checked)} /> Keep watching for new issues</label>
                <button className="bg-yellow-300 px-4 py-2 font-semibold text-black">Start Night Shift</button>
                <button type="button" className="border border-white/30 px-4 py-2" onClick={() => post("/api/sessions/stop")}>Stop</button>
                {sessions.length > 0 && (
                    <select className={input} value={selected || sessions[0].id} onChange={e => setSelected(e.target.value)}>
                        {sessions.map(s => <option key={s.id} value={s.id}>{new Date(s.startedAt).toLocaleString()} · {s.status}</option>)}
                    </select>
                )}
            </form>

            {!session ? <p>No night shift has run yet.</p> : (
                <div className="grid gap-6 lg:grid-cols-2">
                    <div className="space-y-4">
                        {session.issues.map(item => (
                            <section key={item.number} className={box}>
                                <p className="mb-3 text-white">Issue #{item.number} · {item.status}</p>
                                <div className="grid grid-cols-6 gap-1 font-mono text-xs">
                                    {STEPS.map((name, index) => {
                                        const step = index + 1;
                                        const tone = item.status === "pr_ready" || step < item.step ? "border-green-400 text-green-400"
                                            : step === item.step && item.status === "failed" ? "border-red-400 text-red-400"
                                            : step === item.step && item.status === "running" ? "border-yellow-300 text-yellow-300 animate-pulse"
                                            : "border-white/20 text-slate-500";
                                        return <span key={name} className={`border-t-4 pt-1 ${tone}`}>{name}</span>;
                                    })}
                                </div>
                                {item.reason && <p className="mt-3 text-sm text-red-400">{item.reason}</p>}
                            </section>
                        ))}
                        <section className={`${box} max-h-96 overflow-auto font-mono text-xs`}>
                            {session.events.slice().reverse().map((event, index) => (
                                <p key={index}><span className="text-slate-500">{new Date(event.time).toLocaleTimeString()}</span> {event.message}</p>
                            ))}
                        </section>
                    </div>
                    <div><MorningReport report={session.report} /></div>
                </div>
            )}
        </main>
    );
}
