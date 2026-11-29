import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commitSha, issueNumber, repoSlug } from "./ports/index.ts";
import { FakeIssueTracker } from "./testing/fake-issue-tracker.ts";
import { FakeRepoHost } from "./testing/fake-repo-host.ts";
import { gatherUiChanges } from "./ui-changes.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const FIRST = commitSha("1111111111111111111111111111111111111111");

describe("gatherUiChanges", () => {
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

    assert.deepEqual(await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review"), {
      base: FIRST,
      files: [
        { path: "src/app.tsx", patch: "a" },
        { path: "src/app.css", patch: "b" },
        { path: "index.html", patch: "c" },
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

    assert.deepEqual(await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review"), {
      base: atLatest,
      files: [{ path: "a.tsx", patch: "x" }],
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

    assert.equal((await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review")).base, FIRST);
  });

  it("reports a UI file without a patch as too big, still listing it", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, {
      files: [{ path: "a.tsx", patch: "x" }, { path: "huge.css" }],
      cutOff: false,
    });

    assert.deepEqual(await gatherUiChanges({ tracker, repoHost }, PILOT, "design-review"), {
      base: FIRST,
      files: [{ path: "a.tsx", patch: "x" }, { path: "huge.css" }],
      tooBig: true,
    });
  });

  it("reports a comparison cut off at the host's limit as too big", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "a.tsx", patch: "x" }], cutOff: true });

    assert.equal((await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review")).tooBig, true);
  });

  it("does not count a non-UI file without a patch as too big", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.setFirstCommit(PILOT, FIRST);
    repoHost.setComparison(PILOT, FIRST, { files: [{ path: "logo.png" }], cutOff: false });

    assert.equal((await gatherUiChanges({ tracker, repoHost }, PILOT, "ux-review")).tooBig, false);
  });
});
