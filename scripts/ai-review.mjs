/**
 * AI pull request review using any OpenAI-compatible chat completions API.
 *
 * Required environment:
 *   AI_BASE_URL, AI_MODEL, AI_API_KEY  - the model endpoint (e.g. DashScope compatible-mode)
 *   GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, BASE_SHA, HEAD_SHA
 * Optional: PR_TITLE, PR_BODY, AI_REVIEW_MAX_DIFF_CHARS,
 *   AI_REVIEW_PREVIOUS_SHA (review only what changed since that commit, instead of
 *   the value recorded in the bot's own previous comment),
 *   AI_REVIEW_DRY_RUN (build the review scope, report it, post nothing)
 *
 * Why the scope is chosen the way it is — each rule here exists because of a way
 * this bot previously reported already-fixed code as missing:
 *
 *   1. Only the changes since the last reviewed commit are sent. A whole-branch
 *      diff grows with every push, so a fixed budget shows the oldest files and
 *      drops exactly the commits that answer the previous round.
 *   2. The budget is handed out one chunk per file in rounds, and files that
 *      arrived with an empty patch or were cut off are recorded as *unread* in the
 *      comment marker. The next run reviews those paths first, against the whole
 *      branch, so a change that never reached the model cannot be forgotten.
 *   3. Findings from the previous comment are carried into the new one, together
 *      with the current content of the files they cite. Replacing the comment
 *      would otherwise erase an unfixed bug just because the newest push touched
 *      unrelated files.
 *
 * The pure parts of that logic live in ai-review-lib.mjs so they can be unit
 * tested without a checkout, an API token or a model.
 */
import { execFileSync } from "node:child_process";
import {
  allocate,
  citedPaths,
  parseFindings,
  parseMarker,
  parseNameStatus,
  partitionCarried,
  renderMarker,
} from "./ai-review-lib.mjs";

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
const RECHECK_FILE_CHARS = 4000;
const RECHECK_MAX_FILES = 4;
const MARKER = "<!-- ai-review -->";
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
 * Our own previous comment on this PR, plus what it recorded: the commit it
 * reviewed, the paths it could not show, and the findings it raised.
 */
async function fetchPrevious() {
  const url = `https://api.github.com/repos/${repo}/issues/${prNumber}/comments?per_page=100`;
  const res = await fetch(url, { headers: apiHeaders });
  if (!res.ok) return {};
  const comments = await res.json();
  const mine = (Array.isArray(comments) ? comments : []).filter(
    (c) => c.user?.login === "github-actions[bot]" && c.body?.includes(MARKER),
  );
  const existing = mine.at(-1);
  if (!existing) return {};
  const { head, unread } = parseMarker(existing.body);
  return { existing, previousSha: head, previousUnread: unread, previousFindings: parseFindings(existing.body) };
}

const {
  existing,
  previousSha: reviewedSha,
  previousUnread = [],
  previousFindings = [],
} = await fetchPrevious();

const previousSha = previousShaEnv || reviewedSha;
const usablePrevious =
  previousSha && previousSha !== headSha && gitOk("merge-base", "--is-ancestor", previousSha, headSha)
    ? previousSha
    : undefined;

const range = usablePrevious ? `${usablePrevious}...${headSha}` : `${baseSha}...${headSha}`;
const wholeRange = `${baseSha}...${headSha}`;

const patchFor = (path, scope) => {
  try {
    return git("diff", "--no-color", "--unified=3", scope, "--", path);
  } catch {
    return "";
  }
};

const currentContent = (path) => {
  try {
    const text = git("show", `${headSha}:${path}`);
    return text.length > RECHECK_FILE_CHARS
      ? `${text.slice(0, RECHECK_FILE_CHARS)}\n[truncated: ${path}]`
      : text;
  } catch {
    return null;
  }
};

const stat = git("diff", "--stat", range);
// `-z` or paths with non-ASCII characters arrive octal-escaped and quoted, which is
// a display form, not a pathspec: passing it back yields an empty diff.
const entries = parseNameStatus(git("diff", "--name-status", "--find-renames", "-z", range));
const nameStatus = entries.map((entry) => `${entry.status}\t${entry.path}`).join("\n");
const wholeSummary = usablePrevious
  ? git("diff", "--stat", wholeRange).trim().split("\n").slice(-1)[0]
  : "";

const inScope = new Set(entries.map((entry) => entry.path));

/**
 * Files the last run could not show are re-read against the whole branch, and first
 * in line for the budget: they are the changes the model has never seen.
 */
const carriedPaths = previousUnread.filter((path) => !inScope.has(path));
const carried = carriedPaths
  .map((path) => ({ status: "~", path, patch: patchFor(path, wholeRange) }))
  .filter((file) => !LOW_VALUE.some((re) => re.test(file.path)));

const skip = [];
const prose = [];
const code = [...carried];
for (const entry of entries) {
  if (entry.status.startsWith("D")) {
    skip.push(`${entry.path} (deleted)`);
    continue;
  }
  if (LOW_VALUE.some((re) => re.test(entry.path))) {
    skip.push(entry.path);
    continue;
  }
  const file = { ...entry, patch: patchFor(entry.path, range) };
  (PROSE.some((re) => re.test(entry.path)) ? prose : code).push(file);
}

const primary = allocate(code, MAX_DIFF_CHARS);
// Prose gets only what the code pass left, never a fresh budget.
const remaining = MAX_DIFF_CHARS - primary.used;
const docs = remaining > 0
  ? allocate(prose, remaining, FILE_CHUNK)
  : { blocks: [], fullyShown: [], partiallyShown: [], notShown: prose.map((file) => file.path), unread: prose.map((file) => file.path), used: 0 };

const unread = [...new Set([...primary.unread, ...docs.unread])];

/**
 * Current text of files the previous findings cite but this increment does not
 * touch, so "re-audit it" is an instruction the model can actually carry out.
 */
const recheckPaths = citedPaths(previousFindings.map((finding) => finding.text).join("\n"))
  .filter((path) => !inScope.has(path) && !LOW_VALUE.some((re) => re.test(path)))
  .slice(0, RECHECK_MAX_FILES)
  .filter((path) => patchFor(path, wholeRange) !== "");
const recheckText = recheckPaths
  .map((path) => {
    const content = currentContent(path);
    return content === null ? "" : `--- current content: ${path} ---\n${content}`;
  })
  .filter(Boolean)
  .join("\n\n");

const diffBlocks = [...primary.blocks, ...docs.blocks]
  .map((block) =>
    block.first ? block.chunk : `--- continued: ${block.path} ---\n${block.chunk}`,
  )
  .join("\n");

const coverage = [
  `Files fully included: ${primary.fullyShown.length + docs.fullyShown.length}`,
  `Excerpted: ${[...primary.partiallyShown, ...docs.partiallyShown].join(", ") || "none"}`,
  `Not included: ${[...primary.notShown, ...docs.notShown].join(", ") || "none"}`,
  `Carried unread paths from the previous run: ${carriedPaths.join(", ") || "none"}`,
  `Current content supplied for re-audit: ${recheckPaths.join(", ") || "none"}`,
  `Described only (translations, lockfiles, build output, deletions): ${skip.join(", ") || "none"}`,
].join("\n");

const priorBlock = previousFindings.length
  ? [
      "Findings from the previous review of this pull request. For each one, state",
      "explicitly whether this increment fixes it, and keep it in your findings if it",
      "does not:",
      "",
      previousFindings.map((finding) => finding.text).join("\n\n"),
    ].join("\n")
  : "This is the first review of this pull request.";

const scopeNote = usablePrevious
  ? [
      `The previous review of this pull request covered commit ${usablePrevious.slice(0, 7)}.`,
      `The diff below is the work done since then (incremental review), plus any paths the previous run could not show in full. Whole branch for context: ${wholeSummary}`,
    ].join("\n")
  : "The diff below covers the whole branch against the base.";

const systemPrompt = [
  "You are an experienced senior engineer doing a pull request review.",
  "Review the diff for: correctness bugs, runtime errors, concurrency/race conditions, security issues, resource leaks, error handling gaps, and important performance problems.",
  "Do not comment on style preferences, formatting, or missing comments.",
  "Classify each finding as P1 (must fix), P2 (should fix) or P3 (nice to have), and cite the file and line where possible.",
  "The diff is an excerpt chosen to cover as many files as the budget allows, and the coverage list says exactly what is and is not shown. Absence from the diff is not evidence that something is missing from the code: never report a fix as absent unless you can point at code in the diff that contradicts it.",
  "You are given the previous review's findings. Re-audit each of them against the increment and the supplied current file contents, and report its status (fixed, still open, or cannot verify from what you were given). Do not silently drop one.",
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
  priorBlock,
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
  recheckText ? `\n\n${recheckText}` : "",
].join("\n");

if (dryRun) {
  console.log(scopeNote);
  console.log(coverage);
  console.log(`files in scope: ${entries.length}`);
  console.log(`previous findings carried: ${previousFindings.length}`);
  console.log(`unread recorded for next run: ${unread.join(", ") || "none"}`);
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

// Never let a new comment lose an earlier finding: anything this review does not
// mention by title is repeated here, verbatim, regardless of what the model says.
// A finding the model did not mention is kept, but how it is kept depends on
// whether this increment could have fixed it: text verbatim when the files it cites
// were not touched (the reviewer never saw that code), and a one-line re-reviewed
// note when they were (repeating it would advertise an already-fixed issue).
const touchedPaths = [...new Set([...entries.map((entry) => entry.path), ...carriedPaths])];
const { carry, reReviewed } = partitionCarried(previousFindings, review, touchedPaths);
const carriedBlock = carry.length || reReviewed.length
  ? [
      "## Carried forward from earlier reviews",
      "",
      "The comment is updated in place, so without this section a finding the newest",
      "round did not repeat would vanish from the PR even while still unfixed.",
      carry.length
        ? ["", "Not covered by this increment — kept in full:", "", carry.map((finding) => finding.text).join("\n\n")].join("\n")
        : "",
      reReviewed.length
        ? [
            "",
            "The files these cite changed in this increment, so they were re-reviewed",
            "rather than repeated; re-open one if the change did not address it:",
            "",
            reReviewed.map((finding) => `- ${finding.title}`).join("\n"),
          ].join("\n")
        : "",
    ]
      .filter(Boolean)
      .join("\n")
  : "";

const coverageNotice = unread.length
  ? [
      `> **Incomplete coverage:** ${unread.length} file(s) could not be shown in full within`,
      "the diff budget, so this review is not a clean bill of health for them. They are",
      `recorded in the marker below and reviewed first on the next push: ${unread
        .slice(0, 12)
        .join(", ")}${unread.length > 12 ? ", …" : ""}`,
    ].join("\n")
  : "";

const body = [
  "## AI Review",
  "",
  coverageNotice,
  review,
  carriedBlock,
  `<details><summary>Review scope</summary>\n\n${scopeNote}\n\n${coverage}\n\n</details>`,
  "",
  `<sub>Model: \`${model}\` · commit \`${headSha.slice(0, 7)}\` · ${renderMarker(headSha, unread)} · ${MARKER}</sub>`,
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
  `AI review posted to ${repo}#${prNumber} (${usablePrevious ? `increment since ${usablePrevious.slice(0, 7)}` : "full branch diff"}; unread: ${unread.length})`,
);
