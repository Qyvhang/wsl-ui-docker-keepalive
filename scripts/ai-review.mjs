/**
 * AI pull request review using any OpenAI-compatible chat completions API.
 *
 * Required environment:
 *   AI_BASE_URL, AI_MODEL, AI_API_KEY  - the model endpoint (e.g. DashScope compatible-mode)
 *   GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, BASE_SHA, HEAD_SHA
 * Optional: PR_TITLE, PR_BODY, AI_REVIEW_MAX_DIFF_CHARS
 *   AI_REVIEW_PREVIOUS_SHA - treat that commit as already reviewed (local runs; the
 *     value normally comes from the marker in the bot's own previous comment)
 *   AI_REVIEW_DRY_RUN - build the review scope and report what would be sent, then
 *     exit without calling the model or posting a comment
 *
 * How the diff is chosen, and why it matters:
 *
 * A pull request diff grows with every push. Slicing it to a fixed budget from the
 * front therefore shows the model the *oldest* files and silently drops the newest
 * ones — which is exactly the commits that answer the previous review round. The
 * reviewer then reports those findings again, and the PR looks one round behind no
 * matter how fast it is fixed. Two rules avoid that:
 *
 *   1. Only the changes since the previously reviewed commit are sent, so the
 *      budget covers the increment instead of re-sending history already reviewed.
 *   2. Whatever is left is allocated per file in rounds, and every omission is
 *      named in the prompt — an excerpt is not evidence that code is missing.
 *
 * The reviewed commit is recorded in the comment body (see HEAD_MARKER) so the next
 * run can find it.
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
  AI_REVIEW_MAX_DIFF_CHARS: maxDiffChars,
  AI_REVIEW_PREVIOUS_SHA: previousShaEnv,
  AI_REVIEW_DRY_RUN: dryRun,
} = process.env;

const MAX_DIFF_CHARS = Number(maxDiffChars) > 0 ? Number(maxDiffChars) : 120000;
const MARKER = "<!-- ai-review -->";
const HEAD_MARKER = `<!-- ai-review-head: ${headSha} -->`;
/** Patch text that carries no logic for a reviewer: translations, lockfiles, build output. */
const LOW_VALUE = [
  /^src\/i18n\/locales\//,
  /(^|\/)(package-lock|Cargo\.lock|pnpm-lock|bun\.lockb?)\.jsonl?$/,
  /(^|\/)(dist|build|target|node_modules)\//,
  /\.min\.(js|css)$/,
  /^src-tauri\/gen\//,
  /^docs\/screenshots\//,
];
/** Prose is worth knowing about but must not starve the code of the budget. */
const PROSE = [/^docs\//, /\.md$/i];
const FILE_CHUNK = 8000;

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

const gitOk = (...args) => {
  try {
    git(...args);
    return true;
  } catch {
    return false;
  }
};

const apiHeaders = {
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "Content-Type": "application/json",
  "User-Agent": "wsl-ui-dev-ai-review",
};

/**
 * The commit the previous run reviewed. When it is an ancestor of this head, only
 * the work done since then needs reviewing; anything else (first run, a force
 * push, a rebase that dropped it) falls back to the whole branch diff.
 */
async function findPreviousSha() {
  const url = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  const res = await fetch(url, { headers: apiHeaders });
  if (!res.ok) return { existing: undefined, previousSha: undefined };
  const comments = await res.json();
  const list = Array.isArray(comments) ? comments : [];
  const mine = list.filter(
    (c) => c.user?.login === "github-actions[bot]" && c.body?.includes(MARKER),
  );
  const existing = mine.at(-1);
  const match = existing?.body?.match(/<!-- ai-review-head: ([0-9a-f]{7,40}) -->/);
  return { existing, previousSha: match?.[1] };
}

const { existing, previousSha: reviewedSha } = await findPreviousSha();
const previousSha = previousShaEnv || reviewedSha;

const usablePrevious =
  previousSha && previousSha !== headSha && gitOk("merge-base", "--is-ancestor", previousSha, headSha)
    ? previousSha
    : undefined;

const range = usablePrevious ? `${usablePrevious}...${headSha}` : `${baseSha}...${headSha}`;
const wholeRange = `${baseSha}...${headSha}`;

const stat = git("diff", "--stat", range);
const nameStatus = git("diff", "--name-status", range).trim();
const wholeStat = usablePrevious ? git("diff", "--stat", wholeRange).trim().split("\n").slice(-1)[0] : "";

/**
 * Per-file patches, in the order they should be sent: logic first, prose last,
 * low-value churn described but not pasted.
 */
function collectFiles() {
  const entries = nameStatus
    .split("\n")
    .map((line) => line.trim().split(/\t+/))
    .filter((parts) => parts.length >= 2)
    .map((parts) => ({ status: parts[0], path: parts.at(-1) }));

  const skip = [];
  const prose = [];
  const code = [];
  for (const entry of entries) {
    if (entry.status.startsWith("D")) {
      skip.push(`${entry.path} (deleted)`);
      continue;
    }
    if (LOW_VALUE.some((re) => re.test(entry.path))) {
      skip.push(entry.path);
      continue;
    }
    let patch = "";
    try {
      patch = git("diff", "--no-color", "--unified=3", range, "--", entry.path);
    } catch {
      skip.push(`${entry.path} (diff unavailable)`);
      continue;
    }
    const file = { ...entry, patch };
    (PROSE.some((re) => re.test(entry.path)) ? prose : code).push(file);
  }
  return { code, prose, skip };
}

const { code, prose, skip } = collectFiles();

/**
 * Hand out the budget one chunk per file in rounds: every changed file gets a
 * first slice before any file gets a second one. A front slice of the whole diff
 * would instead show a handful of early files in full and nothing at all of the
 * rest — and "nothing of the rest" reads to a model as "not implemented".
 */
function allocate(files, budget) {
  const taken = files.map(() => 0);
  const out = [];
  let used = 0;
  let progress = true;
  while (used < budget && progress) {
    progress = false;
    for (const [index, file] of files.entries()) {
      if (taken[index] >= file.patch.length) continue;
      const room = budget - used;
      if (room <= 0) break;
      const take = Math.min(FILE_CHUNK, file.patch.length - taken[index], room);
      if (take <= 0) break;
      out.push({ path: file.path, status: file.status, chunk: file.patch.slice(taken[index], taken[index] + take), first: taken[index] === 0 });
      taken[index] += take;
      used += take;
      progress = true;
    }
  }
  const fullyShown = files
    .map((file, index) => ({ file, index }))
    .filter(({ file, index }) => taken[index] >= file.patch.length)
    .map(({ file }) => file.path);
  const partiallyShown = files
    .map((file, index) => ({ file, index }))
    .filter(({ file, index }) => taken[index] > 0 && taken[index] < file.patch.length)
    .map(({ file, index }) => `${file.path} (${taken[index]}/${file.patch.length} chars)`);
  const notShown = files.filter((_, index) => taken[index] === 0).map((file) => file.path);
  return { blocks: out, fullyShown, partiallyShown, notShown };
}

const primary = allocate(code, MAX_DIFF_CHARS);
// The prose pass gets only what the code pass left, never a fresh budget: two
// full budgets would make the configured cap meaningless.
const remaining = MAX_DIFF_CHARS - primary.blocks.reduce((sum, block) => sum + block.chunk.length, 0);
const docs = remaining > 0
  ? allocate(prose, remaining)
  : { blocks: [], fullyShown: [], partiallyShown: [], notShown: prose.map((file) => file.path) };

// Round-robin means a file can resume after another one's chunk, and only the
// first slice carries the `diff --git` header. Label the resumes.
const diffBlocks = [...primary.blocks, ...docs.blocks]
  .map((block) =>
    block.first ? block.chunk : `--- continued: ${block.path} ---\n${block.chunk}`,
  )
  .join("\n");

const coverage = [
  `Files fully included: ${primary.fullyShown.length + docs.fullyShown.length}`,
  `Excerpted: ${[...primary.partiallyShown, ...docs.partiallyShown].join(", ") || "none"}`,
  `Not included: ${[...primary.notShown, ...docs.notShown].join(", ") || "none"}`,
  `Described only (translations, lockfiles, build output, deletions): ${skip.join(", ") || "none"}`,
].join("\n");

const scopeNote = usablePrevious
  ? [
      `The previous review of this pull request covered commit ${usablePrevious.slice(0, 7)}.`,
      `The diff below is only what changed since then (incremental review), plus a whole-branch summary line: ${wholeStat}`,
      "Re-audit the earlier findings against this increment: if one is now fixed, say so instead of repeating it.",
    ].join("\n")
  : "The diff below covers the whole branch against the base.";

const systemPrompt = [
  "You are an experienced senior engineer doing a pull request review.",
  "Review the diff for: correctness bugs, runtime errors, concurrency/race conditions, security issues, resource leaks, error handling gaps, and important performance problems.",
  "Do not comment on style preferences, formatting, or missing comments.",
  "Classify each finding as P1 (must fix), P2 (should fix) or P3 (nice to have), and cite the file and line where possible.",
  "The diff is an excerpt chosen to cover as many files as the budget allows, and the coverage list says exactly what is and is not shown. Absence from the diff is not evidence that something is missing from the code: never report a fix as absent unless you can point at code in the diff that contradicts it.",
  "The PR description may list findings for someone else to fix. Treat that list as a claim, not as fact: report a listed item only if the diff you were given still shows the defect.",
  "Statements written by the author about what their own commits do are also claims, not facts.",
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
  scopeNote,
  "",
  "Diff coverage for this review:",
  coverage,
  "",
  "Files changed in this scope:",
  nameStatus,
  "",
  "Diff stat:",
  stat,
  "",
  "Diff:",
  "",
  diffBlocks,
].join("\n");

if (dryRun) {
  console.log(scopeNote);
  console.log(coverage);
  console.log(`files in scope: ${nameStatus.split("\n").filter(Boolean).length}`);
  console.log(`prompt chars: ${userPrompt.length} of ${MAX_DIFF_CHARS} diff budget`);
  process.exit(0);
}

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

const body = [
  "## AI Review",
  "",
  review,
  usablePrevious ? "" : "",
  `<details><summary>Review scope</summary>\n\n${scopeNote}\n\n${coverage}\n\n</details>`,
  "",
  `<sub>Model: \`${model}\` · commit \`${headSha.slice(0, 7)}\` · ${HEAD_MARKER} · ${MARKER}</sub>`,
].join("\n");

const commentRes = existing
  ? await fetch(`https://api.github.com/repos/${repo}/issues/comments/${existing.id}`, {
      method: "PATCH",
      headers: apiHeaders,
      body: JSON.stringify({ body }),
    })
  : await fetch(`https://api.github.com/repos/${repo}/issues/${prNumber}/comments`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ body }),
    });

if (!commentRes.ok) {
  fail(`Failed to post review comment: ${commentRes.status} ${(await commentRes.text()).slice(0, 300)}`);
}
console.log(
  `AI review posted to ${repo}#${prNumber} (${usablePrevious ? `increment since ${usablePrevious.slice(0, 7)}` : "full branch diff"})`,
);
