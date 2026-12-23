// Environment for child processes that run repository or AI-written code: no secrets.
function safeEnvironment(extra) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        !/(?:API_KEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|PRIVATE_KEY)$/i.test(name)));
    return { ...env, ...(extra || {}) };
}
module.exports = safeEnvironment;
