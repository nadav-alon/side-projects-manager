import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pullRequestLabel, pullRequestUrl, repoSlug } from "./ports/index.ts";
import { FakeRepoHost } from "./testing/fake-repo-host.ts";
import { gatherWaitingList } from "./waiting-list.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const ATLAS = repoSlug("nadav-alon/atlas");

describe("gatherWaitingList", () => {
  it("reports each project's open pull requests, with draft, mergeability and labels", async () => {
    const repoHost = new FakeRepoHost();
    const draft = pullRequestUrl("https://github.com/nadav-alon/pilot/pull/3");
    const ready = pullRequestUrl("https://github.com/nadav-alon/pilot/pull/4");
    const other = pullRequestUrl("https://github.com/nadav-alon/atlas/pull/9");
    const needsRebase = pullRequestLabel("needs-rebase");
    repoHost.setOpenPullRequests(PILOT, [
      { url: draft, labels: [] },
      { url: ready, labels: [needsRebase] },
    ]);
    repoHost.setOpenPullRequests(ATLAS, [{ url: other, labels: [] }]);
    repoHost.setPullRequestDraft(draft, true);
    repoHost.mergeStatus = (pullRequest) => (pullRequest === ready ? "conflicting" : "clean");

    const waiting = await gatherWaitingList({ repoHost }, [PILOT, ATLAS]);

    assert.deepEqual(waiting, [
      {
        repo: PILOT,
        pullRequests: [
          { url: draft, draft: true, merge: "clean", labels: [] },
          { url: ready, draft: false, merge: "conflicting", labels: [needsRebase] },
        ],
      },
      {
        repo: ATLAS,
        pullRequests: [{ url: other, draft: false, merge: "clean", labels: [] }],
      },
    ]);
  });
});
