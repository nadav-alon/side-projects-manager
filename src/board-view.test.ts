import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BoardIssue, BoardPullRequest } from "./board.ts";
import { columnOf } from "./board-view.js";
import { issueNumber, pullRequestUrl } from "./ports/index.ts";

function issue(overrides: Partial<BoardIssue> = {}): BoardIssue {
  return {
    number: issueNumber(1),
    title: "Work",
    url: "https://github.com/nadav-alon/pilot/issues/1",
    state: "open",
    labels: [],
    kind: "implementation",
    supertask: false,
    openBlockers: [],
    ...overrides,
  };
}

const PULL_REQUEST: BoardPullRequest = {
  url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/9"),
  draft: true,
  checks: "pending",
  needsRebase: false,
};

describe("columnOf", () => {
  it("puts needs-triage and needs-info in Triage", () => {
    assert.equal(columnOf(issue({ labels: ["needs-triage"] })), "triage");
    assert.equal(columnOf(issue({ labels: ["needs-info"] })), "triage");
  });

  it("splits Ready into agent and human", () => {
    assert.equal(columnOf(issue({ labels: ["ready-for-agent"] })), "ready-agent");
    assert.equal(columnOf(issue({ labels: ["ready-for-human"] })), "ready-human");
  });

  it("puts an issue with a linked pull request in In PR, whatever its label", () => {
    assert.equal(
      columnOf(issue({ labels: ["ready-for-agent"], pullRequest: PULL_REQUEST })),
      "in-pr",
    );
  });

  it("puts a closed issue in Done", () => {
    assert.equal(columnOf(issue({ state: "closed", labels: ["ready-for-agent"] })), "done");
  });

  it("shows no card for wontfix, a supertask, a machine ticket or an unlabelled issue", () => {
    assert.equal(columnOf(issue({ labels: ["ready-for-agent", "wontfix"] })), undefined);
    assert.equal(columnOf(issue({ labels: ["ready-for-agent"], supertask: true })), undefined);
    assert.equal(columnOf(issue({ labels: ["ready-for-agent"], kind: "review" })), undefined);
    assert.equal(columnOf(issue({ state: "closed", kind: "rebase" })), undefined);
    assert.equal(columnOf(issue()), undefined);
  });
});
