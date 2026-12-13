import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { appName, commitSha, issueNumber, repoSlug } from "./ports/index.ts";
import { FakeIssueTracker } from "./testing/fake-issue-tracker.ts";
import { FakeRepoHost } from "./testing/fake-repo-host.ts";
import { gatherUiChanges, type UiChanges } from "./ui-changes.ts";
import type { UiReviewKind } from "./ports/index.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const FIRST = commitSha("1111111111111111111111111111111111111111");
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-11T12:00:00Z");

const pinPatch = (from: string | null, to: string | null): string =>
  [
    "@@ -5,3 +5,3 @@",
    '   "dependencies": {',
    ...(from === null ? [] : [`-    "household-ui": "github:nadav-alon/household-ui#${from}",`]),
    ...(to === null ? [] : [`+    "household-ui": "github:nadav-alon/household-ui#${to}",`]),
    "   }",
  ].join("\n");

/** The gather where no review is open, narrowed to the changes it found. */
async function changes(
  tracker: FakeIssueTracker,
  repoHost: FakeRepoHost,
  kind: UiReviewKind,
): Promise<UiChanges> {
  const gathered = await gatherUiChanges({ tracker, repoHost }, PILOT, kind, NOW);
  assert.equal(gathered.outcome, "changes");
  return gathered;
}

describe("gatherUiChanges", () => {
  it("lists each UI file with its line counts and no patch", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [{ path: "a.tsx", status: "modified", changes: 5, additions: 3, deletions: 2, patch: "@@ big @@" }],
      cutOff: false,
    });

    assert.deepEqual((await changes(tracker, repoHost, "ux-review")).files, [
      { path: "a.tsx", status: "modified", additions: 3, deletions: 2 },
    ]);
  });

  /** The gather where the only change is a root package.json carrying `patch`. */
  async function gatheredWithManifest(patch: string | undefined, cutOff = false): Promise<UiChanges> {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [{ path: "package.json", status: "modified", ...(patch !== undefined && { patch }) }],
      cutOff,
    });
    repoHost.setFileAt(PILOT, "package.json", FIRST, JSON.stringify({ dependencies: { "household-ui": "github:nadav-alon/household-ui#v1.2.0" } }));
    repoHost.setFile(PILOT, "package.json", JSON.stringify({ dependencies: { "household-ui": "github:nadav-alon/household-ui#v1.3.0" } }));
    return changes(tracker, repoHost, "ux-review");
  }

  it("reports a pin the manifest's patch moves as {from, to}, listing no package.json", async () => {
    const gathered = await gatheredWithManifest(pinPatch("v1.2.0", "v1.3.0"));

    assert.deepEqual(gathered.pin, { from: "v1.2.0", to: "v1.3.0" });
    assert.deepEqual(gathered.files, []);
    assert.equal(gathered.tooBig, false);
  });

  it("reports no pin for a dependency bump elsewhere in package.json", async () => {
    const gathered = await gatheredWithManifest('@@ -1 +1 @@\n-    "left-pad": "1.0.0",\n+    "left-pad": "1.1.0",');

    assert.equal("pin" in gathered, false);
  });

  it("reports a pin added with from null, and a pin removed with to null", async () => {
    assert.deepEqual((await gatheredWithManifest(pinPatch(null, "v1.0.0"))).pin, { from: null, to: "v1.0.0" });
    assert.deepEqual((await gatheredWithManifest(pinPatch("v1.0.0", null))).pin, { from: "v1.0.0", to: null });
  });

  it("reads the pin at both commits where the manifest has no patch", async () => {
    assert.deepEqual((await gatheredWithManifest(undefined)).pin, { from: "v1.2.0", to: "v1.3.0" });
  });

  it("reads the pin at both commits where the comparison was cut off, even with a patch", async () => {
    assert.deepEqual((await gatheredWithManifest("@@ not the pin @@", true)).pin, { from: "v1.2.0", to: "v1.3.0" });
  });

  it("reads a cut-off comparison's pin though package.json is not listed, and reports an unchanged one as none", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [], cutOff: true });
    const manifest = JSON.stringify({ dependencies: { "household-ui": "github:nadav-alon/household-ui#v1.2.0" } });
    repoHost.setFileAt(PILOT, "package.json", FIRST, manifest);
    repoHost.setFile(PILOT, "package.json", manifest);

    assert.equal("pin" in (await changes(tracker, repoHost, "ux-review")), false);
  });

  it("reads a pin missing at the base as added", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "package.json" }], cutOff: false });
    repoHost.setFile(PILOT, "package.json", JSON.stringify({ dependencies: { "household-ui": "github:nadav-alon/household-ui#v1.0.0" } }));

    assert.deepEqual((await changes(tracker, repoHost, "ux-review")).pin, { from: null, to: "v1.0.0" });
  });

  it("leaves out a nested package.json", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [{ path: "apps/x/package.json", status: "modified", patch: pinPatch("v1.2.0", "v1.3.0") }],
      cutOff: false,
    });

    const gathered = await changes(tracker, repoHost, "ux-review");
    assert.deepEqual(gathered.files, []);
    assert.equal("pin" in gathered, false);
  });

  it("counts from the repo's first commit when no review of the kind closed", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [
        { path: "src/app.tsx", patch: "a" },
        { path: "src/app.css", patch: "b" },
        { path: "index.html", patch: "c" },
        { path: "src/app.ts", patch: "d" },
        { path: "README.md", patch: "e" },
      ],
      cutOff: false,
    });

    assert.deepEqual(await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW), {
      outcome: "changes",
      base: FIRST,
      files: [
        { path: "src/app.tsx" },
        { path: "src/app.css" },
        { path: "index.html" },
      ],
      tooBig: false,
    });
  });

  it("counts from the commit at the largest closedAt, whatever order the reviews are listed in", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const earlier = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Earlier" });
    const latest = tracker.addUxReviewTicket(PILOT, { number: issueNumber(2), title: "Latest" });
    const middle = tracker.addUxReviewTicket(PILOT, { number: issueNumber(3), title: "Middle" });
    tracker.closeOutOfBand(earlier, new Date("2026-11-01T00:00:00Z"));
    tracker.closeOutOfBand(latest, new Date("2026-11-03T00:00:00Z"));
    tracker.closeOutOfBand(middle, new Date("2026-11-02T00:00:00Z"));
    const atLatest = commitSha("3333333333333333333333333333333333333333");
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.addDefaultBranchCommit(PILOT, new Date("2026-11-02T12:00:00Z"), commitSha("2222222222222222222222222222222222222222"));
    repoHost.addDefaultBranchCommit(PILOT, new Date("2026-11-03T00:00:00Z"), atLatest);
    repoHost.setComparison(PILOT, atLatest, { files: [{ path: "a.tsx", patch: "x" }], cutOff: false });

    assert.deepEqual(await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW), {
      outcome: "changes",
      base: atLatest,
      files: [{ path: "a.tsx" }],
      tooBig: false,
    });
  });

  it("ignores the other kind's closed reviews", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const design = tracker.addDesignReviewTicket(PILOT, { number: issueNumber(1), title: "Design" });
    tracker.closeOutOfBand(design, new Date("2026-11-03T00:00:00Z"));
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.addDefaultBranchCommit(PILOT, new Date("2026-11-03T00:00:00Z"), commitSha("3333333333333333333333333333333333333333"));

    assert.equal((await changes(tracker, repoHost, "ux-review")).base, FIRST);
  });

  it("reports a UI file without a patch as too big, still listing it", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [{ path: "a.tsx", patch: "x" }, { path: "huge.css" }],
      cutOff: false,
    });

    assert.deepEqual(await gatherUiChanges({ tracker, repoHost }, PILOT, "design-review", NOW), {
      outcome: "changes",
      base: FIRST,
      files: [{ path: "a.tsx" }, { path: "huge.css" }],
      tooBig: true,
    });
  });

  it("reports a comparison cut off at the host's limit as too big", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "a.tsx", patch: "x" }], cutOff: true });

    assert.equal((await changes(tracker, repoHost, "ux-review")).tooBig, true);
  });

  it("does not count a non-UI file without a patch as too big", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "logo.png" }], cutOff: false });

    assert.equal((await changes(tracker, repoHost, "ux-review")).tooBig, false);
  });

  it("does not count a pure rename of a UI file as too big, and keeps a file renamed out of a UI name", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [
        { path: "b.tsx", status: "renamed", previous: "a.tsx", changes: 0 },
        { path: "c.ts", status: "renamed", previous: "c.tsx", changes: 0 },
      ],
      cutOff: false,
    });

    const result = await changes(tracker, repoHost, "ux-review");

    assert.equal(result.tooBig, false);
    assert.deepEqual(result.files.map(({ path }) => path), ["b.tsx", "c.ts"]);
  });

  it("reports an open review of the kind, so no offer is made", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const open = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Open" });
    const closed = tracker.addUxReviewTicket(PILOT, { number: issueNumber(2), title: "Closed" });
    tracker.closeOutOfBand(closed, new Date("2026-11-03T00:00:00Z"));
    repoHost.setFirstCommit(PILOT, FIRST);

    assert.deepEqual(await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW), {
      outcome: "open-review",
      review: { ...open, uxReview: true },
    });
  });

  it("reports a kind whose newest ticket was filed 6 days ago as a recent review, comparing nothing", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const closed = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Closed" });
    const filedAt = new Date(NOW.getTime() - 6 * DAY);
    tracker.createdOutOfBand(closed, filedAt);
    tracker.closeOutOfBand(closed, new Date(NOW.getTime() - 5 * DAY));
    repoHost.setFirstCommit(PILOT, FIRST);
    let compared = 0;
    repoHost.compareFilesSince = async () => {
      compared += 1;
      return { files: [], cutOff: false };
    };

    assert.deepEqual(await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW), {
      outcome: "recent-review",
      review: { ...closed, uxReview: true },
      filedAt,
    });
    assert.equal(compared, 0);
  });

  it("returns the changes when the newest ticket was filed exactly 7 days ago", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const closed = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Closed" });
    tracker.createdOutOfBand(closed, new Date(NOW.getTime() - 7 * DAY));
    tracker.closeOutOfBand(closed, new Date(NOW.getTime() - 6.5 * DAY));
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.addDefaultBranchCommit(PILOT, new Date(NOW.getTime() - 6.5 * DAY), FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [], cutOff: false });

    assert.equal((await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW)).outcome, "changes");
  });

  it("returns the changes once the newest ticket was filed 8 days ago", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const closed = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Closed" });
    tracker.createdOutOfBand(closed, new Date(NOW.getTime() - 8 * DAY));
    tracker.closeOutOfBand(closed, new Date(NOW.getTime() - 7.5 * DAY));
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.addDefaultBranchCommit(PILOT, new Date(NOW.getTime() - 7.5 * DAY), FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [], cutOff: false });

    assert.equal((await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW)).outcome, "changes");
  });

  it("reports an open review whatever its age", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const open = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Old open" });
    tracker.createdOutOfBand(open, new Date(NOW.getTime() - 30 * DAY));
    const fresh = tracker.addUxReviewTicket(PILOT, { number: issueNumber(2), title: "Fresh closed" });
    tracker.createdOutOfBand(fresh, new Date(NOW.getTime() - DAY));
    tracker.closeOutOfBand(fresh, NOW);

    assert.deepEqual(await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW), {
      outcome: "open-review",
      review: { ...open, uxReview: true },
    });
  });

  it("is not held up by an open review of the other kind", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    tracker.addDesignReviewTicket(PILOT, { number: issueNumber(1), title: "Open design" });
    repoHost.setFirstCommit(PILOT, FIRST);

    assert.equal((await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW)).outcome, "changes");
  });
});

describe("gatherUiChanges per app", () => {
  const SECOND = commitSha("2222222222222222222222222222222222222222");
  const ui = (path: string) => ({ path, patch: "x" });

  it("still offers recipes while a catalogue review is open", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const open = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Catalogue" });
    tracker.forAppOutOfBand(open, appName("catalogue"));
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [ui("apps/catalogue/a.tsx"), ui("apps/recipes/b.tsx"), ui("ui/kit.css"), ui("apps/nutrition/c.tsx")],
      cutOff: false,
    });
    const ports = { tracker, repoHost };

    assert.equal((await gatherUiChanges(ports, PILOT, "ux-review", NOW, appName("catalogue"))).outcome, "open-review");
    const recipes = await gatherUiChanges(ports, PILOT, "ux-review", NOW, appName("recipes"));
    assert.equal(recipes.outcome, "changes");
    assert.deepEqual(recipes.outcome === "changes" && recipes.files.map(({ path }) => path), [
      "apps/recipes/b.tsx",
      "ui/kit.css",
    ]);
  });

  it("counts a kit file renamed into or out of a test or doc by its other name", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [
        { path: "ui/a.ts", previous: "ui/a.md", status: "renamed", patch: "x" },
        { path: "ui/b.test.ts", previous: "ui/b.ts", status: "renamed", patch: "x" },
        { path: "ui/c.md", previous: "ui/c.test.ts", status: "renamed", patch: "x" },
      ],
      cutOff: false,
    });

    const recipes = await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW, appName("recipes"));

    assert.deepEqual(recipes.outcome === "changes" && recipes.files.map(({ path }) => path), ["ui/a.ts", "ui/b.test.ts"]);
  });

  it("keeps the extension rule for kit files when no app is given", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [ui("ui/button.ts"), ui("ui/button.css")], cutOff: false });

    const all = await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW);

    assert.deepEqual(all.outcome === "changes" && all.files.map(({ path }) => path), ["ui/button.css"]);
  });

  it("reports a patchless kit font as too big, since a binary file cannot be told from an oversized one", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "ui/fonts/a.woff2" }], cutOff: false });

    const recipes = await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW, appName("recipes"));

    assert.equal(recipes.outcome === "changes" && recipes.tooBig, true);
  });

  it("counts any kit file but tests and docs toward an app", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [
        ui("ui/scripts/household-theme.js"),
        ui("ui/fonts/a.woff2"),
        ui("ui/button.ts"),
        ui("ui/button.test.ts"),
        ui("ui/README.md"),
        ui("ui/docs/guide.html"),
        ui("apps/recipes/data.ts"),
      ],
      cutOff: false,
    });

    const recipes = await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW, appName("recipes"));

    assert.deepEqual(recipes.outcome === "changes" && recipes.files.map(({ path }) => path), [
      "ui/scripts/household-theme.js",
      "ui/fonts/a.woff2",
      "ui/button.ts",
    ]);
  });

  it("leaves another app's base where it was when a review closes", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const closed = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Catalogue" });
    tracker.forAppOutOfBand(closed, appName("catalogue"));
    tracker.createdOutOfBand(closed, new Date("2026-09-01T00:00:00Z"));
    tracker.closeOutOfBand(closed, new Date("2026-10-01T00:00:00Z"));
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.addDefaultBranchCommit(PILOT, new Date("2026-10-01T00:00:00Z"), SECOND);
    repoHost.setComparison(PILOT, FIRST, { files: [ui("apps/recipes/b.tsx")], cutOff: false });
    repoHost.setComparison(PILOT, SECOND, { files: [], cutOff: false });
    const ports = { tracker, repoHost };

    const recipes = await gatherUiChanges(ports, PILOT, "ux-review", NOW, appName("recipes"));
    const catalogue = await gatherUiChanges(ports, PILOT, "ux-review", NOW, appName("catalogue"));

    assert.equal(recipes.outcome === "changes" && recipes.base, FIRST);
    assert.equal(catalogue.outcome === "changes" && catalogue.base, SECOND);
  });

  it("counts a review naming no app for no app's series", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const unnamed = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Old" });
    tracker.createdOutOfBand(unnamed, new Date(NOW.getTime() - DAY));
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [ui("apps/recipes/b.tsx")], cutOff: false });

    const recipes = await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW, appName("recipes"));

    assert.equal(recipes.outcome, "changes");
    assert.equal(recipes.outcome === "changes" && recipes.base, FIRST);
  });

  it("hands the household-ui pin change to every app, even with no UI file of its own", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [{ path: "package.json", status: "modified", patch: pinPatch("v1.2.0", "v1.3.0") }],
      cutOff: false,
    });

    for (const name of ["catalogue", "recipes"]) {
      const gathered = await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review", NOW, appName(name));
      assert.equal(gathered.outcome === "changes" && gathered.files.length, 0, name);
      assert.deepEqual(gathered.outcome === "changes" && gathered.pin, { from: "v1.2.0", to: "v1.3.0" }, name);
    }
  });

  it("keeps the 7-day gap per app", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const recent = tracker.addUxReviewTicket(PILOT, { number: issueNumber(1), title: "Catalogue" });
    tracker.forAppOutOfBand(recent, appName("catalogue"));
    tracker.createdOutOfBand(recent, new Date(NOW.getTime() - DAY));
    tracker.closeOutOfBand(recent, new Date(NOW.getTime() - DAY));
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [], cutOff: false });
    const ports = { tracker, repoHost };

    assert.equal((await gatherUiChanges(ports, PILOT, "ux-review", NOW, appName("catalogue"))).outcome, "recent-review");
    assert.equal((await gatherUiChanges(ports, PILOT, "ux-review", NOW, appName("recipes"))).outcome, "changes");
  });
});
