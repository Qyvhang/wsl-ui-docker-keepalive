/**
 * AI pull request review using any OpenAI-compatible chat completions API.
 *
 * Required environment:
 *   AI_BASE_URL, AI_MODEL, AI_API_KEY  - the model endpoint (e.g. DashScope compatible-mode)
 *   GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, BASE_SHA, HEAD_SHA
 * Optional: PR_TITLE, PR_BODY
 */
import { execFileSync } from "node:child_process";

const {
  AI_BASE_URL: baseUrl,
  AI_MODEL: model,
  AI_API_KEY: apiKey,
  GITHUB_TOKEN: token,
  GITHUB_REPOSITORY: repo,
  PR_NUMBER: prNumber,
  PR_TITLE = "",
  PR_BODY = "",
  BASE_SHA: baseSha,
  HEAD_SHA: headSha,
} = process.env;

const MAX_DIFF_CHARS = 60000;
const MARKER = "<!-- ai-review -->";

function fail(message) {
  console.error(message);
  process.exit(1);
}

for (const [name, value] of Object.entries({
  AI_BASE_URL: baseUrl,
  AI_MODEL: model,
  AI_API_KEY: apiKey,
  GITHUB_TOKEN: token,
  GITHUB_REPOSITORY: repo,
  PR_NUMBER: prNumber,
  BASE_SHA: baseSha,
  HEAD_SHA: headSha,
})) {
  if (!value) fail(`Missing required environment variable: ${name}`);
}

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });

const diff = git("diff", "--no-color", "--unified=3", `${baseSha}...${headSha}`);
const stat = git("diff", "--stat", `${baseSha}...${headSha}`);
const nameStatus = git("diff", "--name-status", `${baseSha}...${headSha}`).trim();

const truncated = diff.length > MAX_DIFF_CHARS;
const reviewDiff = truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff;

const systemPrompt = [
  "You are an experienced senior engineer doing a pull request review.",
  "Review the diff for: correctness bugs, runtime errors, concurrency/race conditions, security issues, resource leaks, error handling gaps, and important performance problems.",
  "Do not comment on style preferences, formatting, or missing comments.",
  "Ignore generated files, lockfiles, and vendored code.",
  "Classify each finding as P1 (must fix), P2 (should fix) or P3 (nice to have), and cite the file and line where possible.",
  "If the diff looks fine, say so plainly. Do not invent issues.",
  "Write in the same language as the PR title/body (Chinese if Chinese, otherwise English).",
  "Respond in Markdown with: 概要 (2-3 sentences), then a findings list, then a short 建议 section. Keep it under 800 words.",
].join(" ");

const userPrompt = [
  `PR title: ${PR_TITLE}`,
  "",
  "PR description:",
  PR_BODY,
  "",
  "Files changed:",
  nameStatus,
  "",
  "Diff stat:",
  stat,
  "",
  `Diff${truncated ? " (truncated)" : ""}:`,
  "",
  reviewDiff,
].join("\n");

const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  },
  body: JSON.stringify({
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    temperature: 0.2,
  }),
});

const responseText = await response.text();
if (!response.ok) {
  fail(`AI API returned ${response.status}: ${responseText.slice(0, 500)}`);
}

let review = "";
try {
  review = JSON.parse(responseText)?.choices?.[0]?.message?.content ?? "";
} catch {
  fail(`Unexpected AI response: ${responseText.slice(0, 300)}`);
}
if (!review.trim()) fail("AI response contained no review text");

const note = truncated
  ? `\n\n> Note: the diff was truncated to ${MAX_DIFF_CHARS} characters before review.`
  : "";
const body = [
  "## AI Review",
  "",
  review,
  note,
  "",
  `<sub>Model: \`${model}\` · commit \`${headSha.slice(0, 7)}\` · ${MARKER}</sub>`,
].join("\n");

const apiHeaders = {
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "Content-Type": "application/json",
  "User-Agent": "wsl-ui-dev-ai-review",
};

// Update our previous review comment on this PR when possible, otherwise post one.
const commentsUrl = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
const commentsRes = await fetch(commentsUrl, { headers: apiHeaders });
const comments = commentsRes.ok ? await commentsRes.json() : [];
const existing = Array.isArray(comments)
  ? comments.find((c) => c.user?.login === "github-actions[bot]" && c.body?.includes(MARKER))
  : undefined;

const commentRes = existing
  ? await fetch(
      `https://api.github.com/repos/${repo}/issues/comments/${existing.id}`,
      { method: "PATCH", headers: apiHeaders, body: JSON.stringify({ body }) },
    )
  : await fetch(commentsUrl.replace("?per_page=100", ""), {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ body }),
    });

if (!commentRes.ok) {
  fail(`Failed to post review comment: ${commentRes.status} ${(await commentRes.text()).slice(0, 300)}`);
}
console.log(`AI review posted to ${repo}#${prNumber}`);