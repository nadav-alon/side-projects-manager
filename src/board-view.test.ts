import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BoardIssue, BoardPullRequest, BoardSnapshot } from "./board.ts";
import { boardCards, columnOf, filterCards, supertasksOf } from "./board-view.js";
import { issueNumber, pullRequestUrl, repoSlug } from "./ports/index.ts";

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

const PILOT = repoSlug("nadav-alon/pilot");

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

function snapshotOf(...issues: BoardIssue[]): BoardSnapshot {
  return {
    generatedAt: "2026-12-09T00:00:00.000Z",
    projects: [
      { repo: PILOT, paused: false, truncated: false, issues },
    ],
  };
}

describe("boardCards", () => {
  it("carries the Queue tab's fields from the labels", () => {
    const [card] = boardCards(
      snapshotOf(
        issue({
          labels: ["ready-for-agent", "priority:2", "size:M", "model:opus", "turboable"],
        }),
      ),
    );

    assert.equal(card?.priority, "2");
    assert.equal(card?.size, "M");
    assert.equal(card?.model, "opus");
    assert.equal(card?.turboable, true);
    assert.equal(card?.column, "ready-agent");
  });

  it("marks a blocked card and lists its blockers, naming the repo of a cross-repo one", () => {
    const [card] = boardCards(
      snapshotOf(
        issue({
          labels: ["ready-for-agent"],
          openBlockers: [
            { repo: PILOT, number: issueNumber(5) },
            { repo: repoSlug("nadav-alon/other"), number: issueNumber(7) },
          ],
        }),
      ),
    );

    assert.equal(card?.blocked, true);
    assert.deepEqual(card?.blockers, ["#5", "nadav-alon/other#7"]);
  });

  it("shows an open machine ticket as a badge on the ticket it serves, not as a card", () => {
    const cards = boardCards(
      snapshotOf(
        issue({ labels: ["ready-for-agent"] }),
        issue({
          number: issueNumber(2),
          kind: "review",
          labels: ["ready-for-agent"],
          parent: { number: issueNumber(1) },
        }),
      ),
    );

    assert.equal(cards.length, 1);
    assert.deepEqual(cards[0]?.machineTickets, ["review"]);
  });

  it("gives a child card its supertask's chip and shows no card for the supertask", () => {
    const parent = { number: issueNumber(3), title: "Epic", closed: 1, total: 4 };
    const cards = boardCards(
      snapshotOf(
        issue({ number: issueNumber(3), title: "Epic", supertask: true, labels: ["ready-for-human"] }),
        issue({ labels: ["ready-for-agent"], parent }),
      ),
    );

    assert.equal(cards.length, 1);
    assert.deepEqual(cards[0]?.parent, parent);
  });

  it("skips a project whose read failed", () => {
    assert.deepEqual(
      boardCards({
        generatedAt: "x",
        projects: [{ repo: PILOT, paused: false, error: "boom" }],
      }),
      [],
    );
  });
});

describe("supertasksOf", () => {
  it("lists every supertask with how many of its sub-issues are closed", () => {
    const parent = { number: issueNumber(3), title: "Epic", closed: 1, total: 4 };
    const supertasks = supertasksOf(
      snapshotOf(
        issue({ number: issueNumber(3), title: "Epic", supertask: true }),
        issue({ labels: ["ready-for-agent"], parent }),
      ),
    );

    assert.equal(supertasks.length, 1);
    assert.equal(supertasks[0]?.title, "Epic");
    assert.equal(supertasks[0]?.closed, 1);
    assert.equal(supertasks[0]?.total, 4);
  });
});

describe("filterCards", () => {
  const OTHER = repoSlug("nadav-alon/other");
  const cards = boardCards({
    generatedAt: "x",
    projects: [
      {
        repo: PILOT,
        paused: false,
        truncated: false,
        issues: [
          issue({ labels: ["ready-for-agent"], parent: { number: issueNumber(3) } }),
          issue({ number: issueNumber(2), labels: ["ready-for-agent"] }),
        ],
      },
      {
        repo: OTHER,
        paused: false,
        truncated: false,
        issues: [issue({ labels: ["ready-for-agent"], parent: { number: issueNumber(3) } })],
      },
    ],
  });

  it("keeps every card when nothing is filtered", () => {
    assert.equal(filterCards(cards).length, 3);
  });

  it("keeps the cards of the projects switched on", () => {
    assert.deepEqual(
      filterCards(cards, { repos: new Set([OTHER]) }).map((card) => card.repo),
      [OTHER],
    );
  });

  it("narrows to a supertask's children, in its own repo", () => {
    const narrowed = filterCards(cards, { supertask: { repo: PILOT, number: issueNumber(3) } });

    assert.deepEqual(narrowed.map((card) => `${card.repo}#${card.number}`), [`${PILOT}#1`]);
  });
});
