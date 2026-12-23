const { GoogleGenAI } = require("@google/genai");

const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY
});

async function analyzeIssue(issue) {

    try {

        const prompt = `
You are a senior software engineer.

Analyze the following GitHub issue.

Title: ${issue.title}

Description: ${issue.description || "No description provided"}

Return your response in valid JSON format:

{
    "summary": "Short issue summary",
    "priority": "High/Medium/Low",
    "difficulty": "Easy/Medium/Hard",
    "suggested_solution": "Proposed solution",
    "implementation_steps": [
        "Step 1",
        "Step 2",
        "Step 3"
    ],
    "coding_instructions": "Instructions for coding agent"
}

Do not assume information that is not provided.
`;

        const models = [...new Set([
            process.env.GEMINI_MODEL,
            "gemini-3.5-flash",
            "gemini-3.6-flash",
            "gemini-3.7-flash",
            "gemini-3.1-flash-lite",
            "gemini-2.5-flash",
            "gemini-2.5-flash-lite",
            "gemini-3.8-flash",
            "gemini-3.5-flash-lite"
        ].filter(Boolean))];

        let response;
        let lastError;
        for (const model of models) {
            try {
                response = await ai.models.generateContent({
                    model,
                    contents: prompt
                });
                console.log(`Analysis Completed with ${model}!`);
                break;
            } catch (error) {
                lastError = error;
                const msg = String(error && error.message || "");
                const retryable = /429|503|UNAVAILABLE|RESOURCE_EXHAUSTED|quota|high demand/i.test(msg);
                if (!retryable) throw error;
                console.warn(`Analysis model ${model} unavailable/quota hit; trying next model...`);
            }
        }
        if (!response) throw lastError;

        const result = JSON.parse(
            response.text.replace(/```json|```/g, "").trim()
        );

        return result;

    } catch (error) {

        console.error("Analysis Agent Error:", error.message);

        throw error;
    }
}

module.exports = analyzeIssue;

console.log("Gemini Key in Agent:", !!process.env.GEMINI_API_KEY);