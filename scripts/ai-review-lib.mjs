/**
 * Pure helpers for scripts/ai-review.mjs, separated so they can be unit-tested
 * without a GitHub API, a model endpoint or a checkout.
 */

/**
 * Parse `git diff --name-status -z` output.
 *
 * Without `-z`, git prints non-ASCII, tab and quote characters in a path as an
 * octal-escaped, quoted display string. Handing that display form back to git as a
 * pathspec matches nothing, so the file's patch comes out empty — and an empty
 * patch was previously reported as "fully included". With `-z` the fields are raw
 * and NUL-separated: `status\0path\0`, or for renames/copies
 * `status\0oldPath\0path\0`.
 */
export function parseNameStatus(raw) {
  const tokens = raw.split("\0").filter((token) => token !== "");
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    // A/M/D/T/U/X/B plus an optional score, and R/C with a mandatory score.
    if (!/^[AMDRCBUTX]\d{0,3}$/.test(status)) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const oldPath = tokens[i + 1];
      const path = tokens[i + 2];
      i += 2;
      if (path) entries.push({ status, path, oldPath });
      continue;
    }
    const path = tokens[i + 1];
    i += 1;
    if (path) entries.push({ status, path });
  }
  return entries;
}

/**
 * Give every file a first slice before any file gets a second one, so a large
 * early file cannot spend the whole budget. Returns the blocks plus the coverage
 * report, including `unread`: paths whose changes did not make it in full.
 *
 * An empty patch for a file that git lists as changed is treated as unread rather
 * than complete — it means the pathspec did not match, which is precisely the
 * silent miss this function exists to surface.
 */
export function allocate(files, budget, chunkSize = 8000) {
  const taken = files.map(() => 0);
  const blocks = [];
  let used = 0;
  let progress = true;
  while (used < budget && progress) {
    progress = false;
    for (const [index, file] of files.entries()) {
      if (taken[index] >= file.patch.length) continue;
      const room = budget - used;
      if (room <= 0) break;
      const take = Math.min(chunkSize, file.patch.length - taken[index], room);
      if (take <= 0) break;
      blocks.push({
        path: file.path,
        chunk: file.patch.slice(taken[index], taken[index] + take),
        first: taken[index] === 0,
      });
      taken[index] += take;
      used += take;
      progress = true;
    }
  }
  const fullyShown = [];
  const partiallyShown = [];
  const notShown = [];
  const unread = [];
  files.forEach((file, index) => {
    if (file.patch.length === 0) {
      notShown.push(file.path);
      unread.push(file.path);
      return;
    }
    if (taken[index] >= file.patch.length) {
      fullyShown.push(file.path);
      return;
    }
    if (taken[index] === 0) {
      notShown.push(file.path);
    } else {
      partiallyShown.push(`${file.path} (${taken[index]}/${file.patch.length} chars)`);
    }
    unread.push(file.path);
  });
  return { blocks, fullyShown, partiallyShown, notShown, unread, used };
}

/**
 * A finding heading as this bot writes it: `**P2 — title**`, optionally followed by
 * a file citation or a one-line summary on the same line. The bold markers are
 * required, so the summary and 建议 prose cannot be mistaken for findings, and
 * whatever trails the closing `**` is ignored — the bot has used both ` — path:line`
 * and ` (path:line)` there.
 */
const FINDING_START = /^\s*(?:[-*]\s*)?\*\*\s*P[123]\b[^—–\n]*[—–]+\s*(.+?)\s*\*\*.*$/;

/**
 * Pull the previous review's findings out of its comment body, so an incremental
 * review can carry them forward instead of replacing them. A finding runs from its
 * heading to the next heading or the end of the findings section.
 */
export function parseFindings(body) {
  if (!body) return [];
  const section = body.split(/\n(?=##\s)/).find((block) => /^##\s*(Findings|问题)/i.test(block));
  const text = section ?? body;
  const findings = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(FINDING_START);
    if (!match) continue;
    const title = match[1].replace(/\*\*/g, "").replace(/[.。]\s*$/, "").trim();
    const collected = [lines[i]];
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      if (FINDING_START.test(lines[j]) || /^#{1,4}\s/.test(lines[j]) || /^<details/.test(lines[j])) break;
      collected.push(lines[j]);
    }
    i = j - 1;
    findings.push({ title, text: collected.join("\n").trim() });
  }
  return findings;
}

/**
 * Which earlier findings this review does not appear to address. Matching is on a
 * fragment of the title, because the model paraphrases; the result only drives a
 * summary line — the full text of every earlier finding is always kept in the
 * comment, so a missed match cannot lose a bug.
 */
export function uncarriedFindings(prior, newReview) {
  const haystack = newReview.toLowerCase();
  return prior.filter((finding) => {
    const fragment = finding.title.toLowerCase().split(/[\s(]/).filter(Boolean).slice(0, 4).join(" ");
    return fragment.length > 0 && !haystack.includes(fragment);
  });
}

/** File paths a review mentions, used to fetch their current content for re-audit. */
export function citedPaths(body) {
  const found = new Set();
  const re = /[A-Za-z0-9_.@/-]+\.[A-Za-z][A-Za-z0-9]*/g;
  for (const match of body?.matchAll(re) ?? []) {
    const path = match[0].replace(/^\/+/, "");
    if (path.includes("/")) found.add(path);
  }
  return [...found];
}

const HEAD_RE = /<!-- ai-review-head: ([0-9a-f]{7,40}) -->/;
const UNREAD_RE = /<!-- ai-review-unread: ([^-]*?) -->/;

/** The marker the previous run left behind: which commit it covered, and what it could not show. */
export function parseMarker(body) {
  const head = body?.match(HEAD_RE)?.[1];
  const unread = (body?.match(UNREAD_RE)?.[1] ?? "")
    .split("|")
    .map((path) => path.trim())
    .filter(Boolean);
  return { head, unread };
}

/**
 * A path may contain spaces, but not `<` or `>`: those could close the HTML comment
 * and forge a second marker. The list is also capped, because it is a hint for the
 * next run rather than a record of everything.
 */
export function renderMarker(head, unread) {
  const safe = (unread ?? [])
    .filter((path) => path && !/[<>\n\r]/.test(path))
    .slice(0, 40);
  const unreadPart = safe.length ? ` · <!-- ai-review-unread: ${safe.join("|")} -->` : "";
  return `<!-- ai-review-head: ${head} -->${unreadPart}`;
}
