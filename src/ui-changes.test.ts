import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { commitSha, repoSlug } from "./ports/index.ts";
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
});
