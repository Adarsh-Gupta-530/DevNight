const axios = require("axios");

async function fetchIssues() {

    try {

        const owner = process.env.GITHUB_OWNER;
        const repo = process.env.GITHUB_REPO;
        const token = process.env.GITHUB_TOKEN;

        const response = await axios.get(
            `https://api.github.com/repos/${owner}/${repo}/issues`,
            {
                headers: {
                    Authorization: `Bearer ${token}`,
                    Accept: "application/vnd.github+json"
                },
                params: {
                    state: "open",
                    per_page: 100
                }
            }
        );

        const issues = response.data
            .filter(issue => !issue.pull_request)
            .map(issue => ({
                number: issue.number,
                title: issue.title,
                description: issue.body,
                labels: issue.labels.map(label => label.name),
                url: issue.html_url
            }));

        console.log("GitHub Issues Found:", issues.length);

        return issues;

    } catch (error) {

        console.error(
            "Issue Agent Error:",
            error.response?.data || error.message
        );

        throw error;
    }
}

module.exports = fetchIssues;