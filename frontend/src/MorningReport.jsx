const clock = value => new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

// Every line comes from the recorded session. Nothing is filled in when there is no data.
export default function MorningReport({ report }) {
    const lines = [];
    const add = (text, tone = "text-slate-300", href) => lines.push({ text, tone, href });

    add(`${report.issuesTotal} issue(s) taken on in ${report.repo}`);
    if (report.pullRequests.length) add(`${report.pullRequests.length} fix(es) turned into pull requests`);
    if (report.testsPassed) add(`${report.testsPassed} test(s) passed`);
    for (const gap of report.interruptions) {
        add(`${clock(gap.stoppedAt)}: the process stopped. ${clock(gap.resumedAt)}: picked up again from step ${gap.step} of 6`);
    }
    for (const item of report.failed) add(`Issue #${item.issue} failed at ${item.step}: ${item.reason}`, "text-red-400");
    if (report.unfinished.length) add(`Not finished: ${report.unfinished.map(n => `#${n}`).join(", ")}`);
    if (report.error) add(report.error, "text-red-400");
    if (report.qualityPassed) add(`SonarQube quality gate: Passed (${report.qualityPassed})`, "text-green-400");
    if (report.qualityFailed) add(`SonarQube quality gate: Not passed (${report.qualityFailed})`, "text-red-400");
    for (const pr of report.pullRequests) {
        add(`Needs you: pull request #${pr.number} to approve`, "text-yellow-300", pr.url);
    }

    const running = report.status === "running";
    return (
        <section className="border border-white/15 bg-gradient-to-b from-yellow-500/10 to-transparent">
            <header className="flex justify-between border-b border-white/10 px-6 py-3 font-mono text-sm">
                <span className="text-yellow-300">☀ {running ? "REPORT SO FAR" : "MORNING REPORT"}</span>
                <span>{clock(report.endedAt || Date.now())}</span>
            </header>
            <div className="px-6 py-5">
                <h2 className="mb-4 text-lg font-semibold text-white">
                    {running ? "The night shift is still working:" : "Good morning. Here is what happened while you were away:"}
                </h2>
                <ul className="list-[square] space-y-3 pl-5">
                    {lines.map((line, index) => (
                        <li key={index} className={line.tone}>
                            {line.href
                                ? <a className="underline" href={line.href} target="_blank" rel="noreferrer">{line.text}</a>
                                : line.text}
                        </li>
                    ))}
                </ul>
            </div>
        </section>
    );
}
