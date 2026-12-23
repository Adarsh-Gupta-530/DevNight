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

        const response = await ai.models.generateContent({
            model: "gemini-3.5-flash-lite",
            contents: prompt
        });

        const result = JSON.parse(
            response.text.replace(/```json|```/g, "").trim()
        );

        console.log("Analysis Completed!");

        return result;

    } catch (error) {

        console.error("Analysis Agent Error:", error.message);

        throw error;
    }
}

module.exports = analyzeIssue;

console.log("Gemini Key in Agent:", !!process.env.GEMINI_API_KEY);