import { describe, expect, it } from "vitest";
import {
  allocate,
  citedPaths,
  parseFindings,
  parseMarker,
  parseNameStatus,
  partitionCarried,
  renderMarker,
  uncarriedFindings,
} from "./ai-review-lib.mjs";

describe("parseNameStatus", () => {
  it("reads NUL-separated records, including paths git would otherwise escape", () => {
    // Without `-z`, git prints `M\t"\344\270\255\346\226\207 \345\220\215.md"`:
    // a display form that matches no pathspec, so the file's diff came back empty
    // and the run reported it as fully reviewed.
    const raw = "M\0src/中文 名.md\0A\0docs/tab\tname.md\0";
    expect(parseNameStatus(raw)).toEqual([
      { status: "M", path: "src/中文 名.md" },
      { status: "A", path: "docs/tab\tname.md" },
    ]);
  });

  it("takes the new path of a rename and keeps the old one", () => {
    const raw = "R096\0src/old.ts\0src/new.ts\0M\0src/other.ts\0";
    expect(parseNameStatus(raw)).toEqual([
      { status: "R096", path: "src/new.ts", oldPath: "src/old.ts" },
      { status: "M", path: "src/other.ts" },
    ]);
  });

  it("ignores anything that is not a status record instead of aborting", () => {
    expect(parseNameStatus("")).toEqual([]);
    expect(parseNameStatus("nonsense\0")).toEqual([]);
  });
});

describe("allocate", () => {
  const files = [
    { path: "a.ts", patch: "A".repeat(50000) },
    { path: "b.ts", patch: "B".repeat(200) },
    { path: "c.ts", patch: "C".repeat(9000) },
  ];

  it("never exceeds the budget it was given", () => {
    const out = allocate(files, 30000, 8000);
    const chars = out.blocks.reduce((sum, block) => sum + block.chunk.length, 0);
    expect(chars).toBeLessThanOrEqual(30000);
    expect(out.used).toBe(chars);
  });

  it("gives every file a first slice before any file gets a second", () => {
    const out = allocate(files, 30000, 8000);
    const order = out.blocks.map((block) => block.path);
    expect(order.slice(0, 3).sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
    // The small file fits entirely and is not reported as a problem.
    expect(out.fullyShown).toContain("b.ts");
  });

  it("records cut-off files as unread instead of calling them reviewed", () => {
    const out = allocate(files, 30000, 8000);
    // a.ts is 50000 chars against a 30000 budget shared with two other files; the
    // others fit. Only what did not fit may be reported as reviewed otherwise.
    expect(out.unread).toEqual(["a.ts"]);
    expect(out.partiallyShown.join(" ")).toMatch(/a\.ts \(\d+\/50000 chars\)/);
    expect(out.fullyShown.sort()).toEqual(["b.ts", "c.ts"]);
  });

  it("treats an empty patch for a listed change as unread, not as reviewed", () => {
    // This is what a quoted-against-real path mismatch looks like from here.
    const out = allocate([{ path: "quoted.ts", patch: "" }], 10000, 8000);
    expect(out.fullyShown).toEqual([]);
    expect(out.notShown).toEqual(["quoted.ts"]);
    expect(out.unread).toEqual(["quoted.ts"]);
    expect(out.blocks).toEqual([]);
  });

  it("repeats the path on a resumed chunk so interleaved files stay attributable", () => {
    const out = allocate([files[0], files[2]], 30000, 8000);
    const resumed = out.blocks.find((block) => !block.first);
    expect(resumed).toBeTruthy();
    expect(resumed.path).toBeTruthy();
  });
});

describe("parseFindings", () => {
  const body = [
    "## AI Review",
    "",
    "## 概要",
    "一句话。",
    "",
    "## Findings",
    "",
    "**P1 — Removed ports still block Create**",
    "`src/components/DockerPage.tsx:491-494` explains the row error leak.",
    "",
    "- **P2 — Lost listeners leave streams running** — `src-tauri/src/docker.rs:3470`.",
    "  More detail here.",
    "",
    "## 建议",
    "Do the thing.",
  ].join("\n");

  it("finds each finding with its severity-stripped title and body", () => {
    const findings = parseFindings(body);
    expect(findings.map((finding) => finding.title)).toEqual([
      "Removed ports still block Create",
      "Lost listeners leave streams running",
    ]);
    expect(findings[0].text).toContain("DockerPage.tsx");
    expect(findings[1].text).toContain("More detail here");
    // The next heading stops the item.
    expect(findings[1].text).not.toContain("Do the thing");
  });

  it("parses the shapes the bot has actually produced", () => {
    // The trailing citation varies — ` — path:line`, ` (path:line)`, or nothing —
    // and a heading that failed to parse would silently drop a carried finding.
    const body = [
      "## Findings",
      "",
      "**P3 — masking still bypassable for env names starting with `-`** (`src-tauri/src/utils.rs:158-159`)",
      "Body line.",
      "",
      "- **P2 — `src/components/DockerEnginePanel.tsx` (~L95–125, `loadConfig`)**",
      "Second body line.",
    ].join("\n");
    expect(parseFindings(body).map((finding) => finding.title)).toEqual([
      "masking still bypassable for env names starting with `-`",
      "`src/components/DockerEnginePanel.tsx` (~L95–125, `loadConfig`)",
    ]);
  });

  it("finds a surviving finding in the carried-forward section", () => {
    // The bot's own review caught this: a section-scanning parser stopped at the
    // model's `## 建议` block, so a carried finding survived exactly one round —
    // the loss the carry-forward exists to prevent, delayed rather than fixed.
    const body = [
      "## AI Review",
      "",
      "## Summary",
      "Nothing new this round.",
      "",
      "## 建议",
      "Ship it.",
      "",
      "## Carried forward from earlier reviews",
      "",
      "**P1 — Reader leaks a child process** (`src-tauri/src/docker.rs:3470`)",
      "The completion thread waits on a follow stream that never ends.",
    ].join("\n");
    const titles = parseFindings(body).map((finding) => finding.title);
    expect(titles).toEqual(["Reader leaks a child process"]);
  });

  it("keeps same-title findings that point at different code", () => {
    // Merging on the title alone would keep the longer explanation and drop the
    // other issue, which is the loss this whole mechanism exists to prevent.
    const body = [
      "## Findings",
      "",
      "**P2 — Missing guard** (`src/store/dockerStore.ts:120`)",
      "The refresh writes state after a distro switch.",
      "",
      "**P2 — Missing guard** (`src-tauri/src/docker.rs:3470`)",
      "The reader ignores a dead channel.",
      "",
      "**P2 — Missing guard** (`src/components/DockerPage.tsx:524-530`)",
      "A third one at another line of another file.",
    ].join("\n");
    const findings = parseFindings(body);
    expect(findings).toHaveLength(3);
    const text = findings.map((finding) => finding.text).join("\n");
    expect(text).toContain("dockerStore.ts:120");
    expect(text).toContain("dead channel");
    expect(text).toContain("another line of another file");
    // Every heading was identical, so identity had to come from the citation.
    expect(new Set(findings.map((finding) => finding.title)).size).toBe(1);
  });

  it("merges copies whose title and citation match, keeping the fuller text", () => {
    const body = [
      "## Findings",
      "",
      "**P2 — Ports shift on delete** (`src/components/DockerPage.tsx:524`)",
      "Short restatement.",
      "",
      "## Carried forward from earlier reviews",
      "",
      "**P2 — Ports shift on delete** (`src/components/DockerPage.tsx:524`)",
      "The original detail, which is considerably longer and more useful.",
    ].join("\n");
    const findings = parseFindings(body);
    expect(findings).toHaveLength(1);
    expect(findings[0].text).toContain("considerably longer");
  });

});

describe("partitionCarried", () => {
  const prior = [
    { title: "Unfixed ports", text: "cites `src/components/DockerPage.tsx`" },
    { title: "Silent stream leak", text: "cites `src-tauri/src/docker.rs`" },
    { title: "Orphan note", text: "cites nothing here" },
  ];

  it("repeats in full only what this increment could not have addressed", () => {
    const review = "## Findings\n\nNothing new in this increment.";
    const { carry, reReviewed } = partitionCarried(prior, review, ["src/components/DockerPage.tsx"]);
    // Ports were touched → re-reviewed, not repeated; the untouched docker.rs finding
    // was never mentioned → carried in full, as is anything with no citation.
    expect(carry.map((finding) => finding.title)).toEqual([
      "Silent stream leak",
      "Orphan note",
    ]);
    expect(reReviewed.map((finding) => finding.title)).toEqual(["Unfixed ports"]);
  });
});

describe("parseFindings without findings", () => {
  it("returns nothing for a review that raised none", () => {
    expect(parseFindings("## AI Review\n\nLGTM, no issues.")).toEqual([]);
    expect(parseFindings("")).toEqual([]);
  });
});

describe("uncarriedFindings", () => {
  const prior = [
    { title: "Removed ports still block Create", text: "one" },
    { title: "Lost listeners leave streams running", text: "two" },
  ];

  it("keeps a finding the new review never mentions", () => {
    const review = "**P3 — Lost listeners leave streams running** — fixed in `2f0e169`.";
    const leftovers = uncarriedFindings(prior, review);
    expect(leftovers.map((finding) => finding.title)).toEqual([
      "Removed ports still block Create",
    ]);
  });

  it("keeps everything when the review mentions nothing", () => {
    expect(uncarriedFindings(prior, "LGTM")).toHaveLength(2);
  });
});

describe("markers", () => {
  it("round-trips the reviewed commit and its unread paths", () => {
    const marker = renderMarker("abc1234567890", ["src/a.ts", "docs/b c.md"]);
    const parsed = parseMarker(`<sub>x · ${marker} · <!-- ai-review --></sub>`);
    expect(parsed.head).toBe("abc1234567890");
    expect(parsed.unread).toEqual(["src/a.ts", "docs/b c.md"]);
  });

  it("has no unread section when everything fit", () => {
    const parsed = parseMarker(renderMarker("deadbeef", []));
    expect(parsed.head).toBe("deadbeef");
    expect(parsed.unread).toEqual([]);
  });

  it("drops values that could forge a second marker or break the comment", () => {
    const marker = renderMarker("abc123", ["ok.ts", "--> <!-- ai-review-head: ffff -->", "a,b.ts"]);
    expect(marker).not.toContain("ffff");
    expect(marker).toContain("ok.ts");
  });

  it("tolerates a comment written before the marker existed", () => {
    expect(parseMarker("<sub>Model: x · commit `1234567` · <!-- ai-review --></sub>")).toEqual({
      head: undefined,
      unread: [],
    });
  });
});

describe("citedPaths", () => {
  it("collects repo paths a finding mentions", () => {
    const paths = citedPaths(
      "See `src/components/DockerPage.tsx:491` and scripts/ai-review.mjs:232, but not README alone.",
    );
    expect(paths).toContain("src/components/DockerPage.tsx");
    expect(paths).toContain("scripts/ai-review.mjs");
    expect(paths).not.toContain("README");
  });
});
