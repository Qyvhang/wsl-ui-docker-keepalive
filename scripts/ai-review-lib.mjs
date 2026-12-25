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
 * Pull every finding out of a review comment, so an incremental review can carry
 * the earlier ones forward.
 *
 * The whole body is scanned rather than one `## Findings` section: the carried
 * block is appended *after* the model's own sections, and a section-based scan
 * would miss it — a finding would survive exactly one round, which is the failure
 * this exists to prevent.
 *
 * Copies are de-duplicated by title **and cited location**, not by title alone. Two
 * distinct findings can carry the same heading while pointing at different files, or
 * at different lines of one file; merging those on the title would keep the longer
 * explanation and silently drop the other issue, which is the loss this function
 * exists to avoid. When the title and the locations do match, it is the same finding
 * appearing in both sections, and the fuller text wins.
 */
export function parseFindings(body) {
  if (!body) return [];
  const findings = [];
  const seen = new Map();
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(FINDING_START);
    if (!match) continue;
    const title = match[1].replace(/\*\*/g, "").replace(/[.。]\s*$/, "").trim();
    const collected = [lines[i]];
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      if (FINDING_START.test(lines[j]) || /^#{1,6}\s/.test(lines[j]) || /^<details/.test(lines[j])) break;
      collected.push(lines[j]);
    }
    i = j - 1;
    const text = collected.join("\n").trim();
    const key = findingIdentity(title, text);
    const previous = seen.get(key);
    if (previous === undefined) {
      seen.set(key, findings.length);
      findings.push({ title, text });
    } else if (text.length > findings[previous].text.length) {
      findings[previous] = { title, text };
    }
  }
  return findings;
}

/** Title plus every cited `path:line`, so same-heading findings stay separate. */
export function findingIdentity(title, text) {
  const locations = [...new Set(citedLocations(text))].sort();
  return `${title.toLowerCase().replace(/\s+/g, " ").trim()} :: ${locations.join(", ")}`;
}

/**
 * Split the findings the current review did not mention into the two cases that
 * deserve different treatment.
 *
 * A finding whose cited files were **not** touched by this increment cannot have
 * been looked at, so its text is carried forward verbatim — dropping it would erase
 * an unfixed bug. A finding whose cited files *were* touched was re-shown to the
 * reviewer with the new code; repeating it in full would advertise an already-fixed
 * issue, so it is listed in one line as re-reviewed instead. Both lists are emitted,
 * so neither case can silently disappear.
 */
export function partitionCarried(prior, newReview, changedPaths) {
  const touched = new Set(changedPaths ?? []);
  const carry = [];
  const reReviewed = [];
  for (const finding of uncarriedFindings(prior, newReview)) {
    const citations = citedPaths(finding.text);
    (citations.some((path) => touched.has(path)) ? reReviewed : carry).push(finding);
  }
  return { carry, reReviewed };
}

/**
 * Which earlier findings the current review does not appear to address, matched on a
 * fragment of the title because the model paraphrases. Matching only decides which
 * section a finding is listed under: the text of every unmatched finding is still
 * written into the comment, so a missed match cannot lose a bug.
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
  return [...new Set(citedLocations(body).map((location) => location.split(":")[0]))]
    .filter((path) => path.includes("/"));
}

/**
 * `path` and `path:line` / `path:line-line` references in a review, with the line
 * part kept: it is what separates two findings that share a heading.
 */
export function citedLocations(body) {
  const found = [];
  const re = /([A-Za-z0-9_.@/-]+\.[A-Za-z][A-Za-z0-9]*)(?::(\d+)(?:-(\d+))?)?/g;
  for (const match of body?.matchAll(re) ?? []) {
    const path = match[1].replace(/^\/+/, "");
    if (!path.includes("/")) continue;
    found.push(match[2] ? `${path}:${match[2]}${match[3] ? `-${match[3]}` : ""}` : path);
  }
  return found;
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
