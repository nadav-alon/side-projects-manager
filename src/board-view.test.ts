import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { BoardIssue, BoardPullRequest, BoardSnapshot } from "./board.ts";
import { loadShowParked, saveShowParked, boardCards, columnOf, visibleColumns, parkedToggleLabel, filterCards, truncationNotices, landedTail, landedFailures, columnHeading, queueNotice, projectColour, usageMeters, queueSections, readTime, supertaskProgress, supertasksOf, landedDays } from "./board-view.js";
import { issueNumber, pullRequestUrl, repoSlug, type RepoSlug } from "./ports/index.ts";
import { epochMilliseconds } from "./ports/epoch-milliseconds.ts";
import { epochSeconds } from "./ports/epoch-seconds.ts";
import { usedPercentage } from "./ports/used-percentage.ts";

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

describe("the Parked toggle", () => {
  const parked = (number: number) =>
    ({ repo: PILOT, number: issueNumber(number), labels: ["parked"] });
  const snapshot = {
    projects: [{ repo: PILOT, issues: [issue(parked(1)), issue(parked(2)), issue({ number: issueNumber(3), labels: ["needs-triage"] })] }],
  } as unknown as BoardSnapshot;

  it("hides the Parked column until the toggle is on, then puts it left of Triage", () => {
    assert.deepEqual(visibleColumns(false).map((column) => column.id), ["triage", "ready-agent", "ready-human", "in-pr", "done"]);
    assert.deepEqual(visibleColumns(true).map((column) => column.id), ["parked", "triage", "ready-agent", "ready-human", "in-pr", "done"]);
  });

  it("labels the toggle with the parked cards counted", () => {
    assert.equal(parkedToggleLabel(boardCards(snapshot)), "Parked (2)");
    assert.equal(parkedToggleLabel([]), "Parked (0)");
  });
});

describe("columnOf", () => {
  it("puts needs-triage and needs-info in Triage", () => {
    assert.equal(columnOf(issue({ labels: ["needs-triage"] })), "triage");
    assert.equal(columnOf(issue({ labels: ["needs-info"] })), "triage");
  });

  it("puts an open parked ticket in Parked, ahead of any triage or ready label", () => {
    assert.equal(columnOf(issue({ labels: ["parked"] })), "parked");
    assert.equal(columnOf(issue({ labels: ["parked", "needs-triage"] })), "parked");
    assert.equal(columnOf(issue({ labels: ["ready-for-agent", "parked"] })), "parked");
  });

  it("keeps a parked ticket with a pull request in In PR, a closed one in Done", () => {
    assert.equal(columnOf(issue({ labels: ["parked"], pullRequest: PULL_REQUEST })), "in-pr");
    assert.equal(columnOf(issue({ state: "closed", labels: ["parked"] })), "done");
  });

  it("puts an open needs-grilling ticket in Triage", () => {
    assert.equal(columnOf(issue({ labels: ["needs-grilling"] })), "triage");
  });

  it("flags a needs-grilling card with needsGrilling, a needs-triage one not", () => {
    const snapshot = {
      projects: [
        {
          repo: PILOT,
          issues: [
            issue({ number: issueNumber(1), labels: ["needs-grilling"] }),
            issue({ number: issueNumber(2), labels: ["needs-triage"] }),
            issue({ number: issueNumber(3), state: "closed" }),
            issue({ number: issueNumber(4), pullRequest: PULL_REQUEST }),
          ],
        },
      ],
    } as unknown as BoardSnapshot;
    assert.deepEqual(
      boardCards(snapshot).map((card) => [card.number, card.needsGrilling]),
      [[1, true], [2, false], [3, false], [4, false]],
    );
  });

  it("keeps a triage label ahead of a ready label", () => {
    assert.equal(columnOf(issue({ labels: ["needs-triage", "ready-for-agent"] })), "triage");
    assert.equal(columnOf(issue({ labels: ["needs-grilling", "ready-for-human"] })), "triage");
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

  it("shows no card for wontfix, a supertask, or a machine ticket", () => {
    assert.equal(columnOf(issue({ labels: ["ready-for-agent", "wontfix"] })), undefined);
    assert.equal(columnOf(issue({ labels: ["ready-for-agent"], supertask: true })), undefined);
    assert.equal(columnOf(issue({ labels: ["ready-for-agent"], kind: "review" })), undefined);
    assert.equal(columnOf(issue({ state: "closed", kind: "rebase" })), undefined);
  });

  it("puts an open ticket with no triage label in Triage, badged; a supertask stays out", () => {
    assert.equal(columnOf(issue()), "triage");
    assert.equal(columnOf(issue({ supertask: true })), undefined);
    const snapshot = {
      projects: [
        {
          repo: PILOT,
          issues: [
            issue({ number: issueNumber(1) }),
            issue({ number: issueNumber(2), labels: ["needs-triage"] }),
          ],
        },
      ],
    } as unknown as BoardSnapshot;
    assert.deepEqual(
      boardCards(snapshot).map((card) => [card.number, card.noTriageLabel]),
      [[1, true], [2, false]],
    );
  });
});

function snapshotOf(...issues: BoardIssue[]): BoardSnapshot {
  return {
    generatedAt: "2026-12-09T00:00:00.000Z",
    halted: false,
    resumeCommand: "npm run resume",
    projects: [
      { repo: PILOT, paused: false, truncated: false, doneTruncated: false, landedTruncated: false, issues, landed: [] },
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
    assert.deepEqual(card?.blockerKeys, [`${PILOT}#5`, "nadav-alon/other#7"]);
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

  it("shows an open ux, design or spec review as a card in its column, carrying its kind", () => {
    const cards = boardCards(
      snapshotOf(
        issue({ number: issueNumber(1), kind: "ux-review", labels: ["ready-for-human"] }),
        issue({ number: issueNumber(2), kind: "design-review", labels: ["ready-for-agent"] }),
        issue({ number: issueNumber(3), kind: "spec-review", labels: ["needs-triage"] }),
      ),
    );

    assert.deepEqual(
      cards.map(({ kind, column }) => [kind, column]),
      [
        ["ux-review", "ready-human"],
        ["design-review", "ready-agent"],
        ["spec-review", "triage"],
      ],
    );
    assert.deepEqual(cards[0]?.machineTickets, []);
  });

  it("gives a child card its supertask's chip and shows no card for the supertask", () => {
    const parent = { number: issueNumber(3), title: "Epic" };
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
        halted: false,
    resumeCommand: "npm run resume",
        projects: [{ repo: PILOT, paused: false, error: "boom" }],
      }),
      [],
    );
  });
});

describe("supertasksOf", () => {
  it("lists every supertask with how many of its sub-issues are closed", () => {
    const supertasks = supertasksOf(
      snapshotOf(issue({ number: issueNumber(3), title: "Epic", supertask: true, subIssueCounts: { closed: 1, total: 4 } })),
    );

    assert.equal(supertasks.length, 1);
    assert.equal(supertasks[0]?.title, "Epic");
    assert.equal(supertasks[0]?.closed, 1);
    assert.equal(supertasks[0]?.total, 4);
  });

  it("carries the counts of a supertask with no child in the snapshot", () => {
    const supertasks = supertasksOf(
      snapshotOf(issue({ supertask: true, subIssueCounts: { closed: 0, total: 0 } })),
    );

    assert.equal(supertasks[0]?.closed, 0);
    assert.equal(supertasks[0]?.total, 0);
  });
});

describe("supertasksOf, open and enabled", () => {
  it("leaves out a closed supertask and those of a project switched off", () => {
    const snapshot = snapshotOf(
      issue({ number: issueNumber(3), title: "Epic", supertask: true }),
      issue({ number: issueNumber(4), title: "Old", supertask: true, state: "closed" }),
    );

    assert.deepEqual(supertasksOf(snapshot).map((entry) => entry.title), ["Epic"]);
    assert.deepEqual(supertasksOf(snapshot, { repos: new Set([PILOT]) }).map((entry) => entry.title), ["Epic"]);
    assert.deepEqual(supertasksOf(snapshot, { repos: new Set() }), []);
  });
});

describe("filterCards", () => {
  const OTHER = repoSlug("nadav-alon/other");
  const cards = boardCards({
    generatedAt: "x",
    halted: false,
    resumeCommand: "npm run resume",
    projects: [
      {
        repo: PILOT,
        paused: false,
        truncated: false,
        doneTruncated: false, landedTruncated: false,
        landed: [],
        issues: [
          issue({ labels: ["ready-for-agent"], parent: { number: issueNumber(3) } }),
          issue({ number: issueNumber(2), labels: ["ready-for-agent"] }),
        ],
      },
      {
        repo: OTHER,
        paused: false,
        truncated: false,
        doneTruncated: false, landedTruncated: false,
        landed: [],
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

describe("landedTail", () => {
  it("says older announcements are not shown when any project's landed read was cut off, without a warning per project", () => {
    const whole = { repo: repoSlug("a/whole"), paused: false, truncated: true, doneTruncated: true, landedTruncated: false, issues: [], landed: [] };
    const cut = { repo: repoSlug("a/cut"), paused: false, truncated: false, doneTruncated: false, landedTruncated: true, issues: [], landed: [] };
    const failed = { repo: repoSlug("a/failed"), paused: false, error: "boom" };

    assert.match(landedTail({ ...snapshotOf(), projects: [whole, cut, failed] }) ?? "", /^Older announcements/);
    assert.doesNotMatch(landedTail({ ...snapshotOf(), projects: [cut] }) ?? "", /a\/cut/);
    assert.equal(landedTail({ ...snapshotOf(), projects: [whole, failed] }), undefined);
    assert.deepEqual(truncationNotices({ ...snapshotOf(), projects: [cut] }), []);
  });

  it("says nothing of a cut project the filter hides", () => {
    const whole = { repo: repoSlug("a/whole"), paused: false, truncated: false, doneTruncated: false, landedTruncated: false, issues: [], landed: [] };
    const cut = { ...whole, repo: repoSlug("a/cut"), landedTruncated: true };
    const snapshot = { ...snapshotOf(), projects: [whole, cut] };
    assert.equal(landedTail(snapshot, new Set([whole.repo])), undefined);
    assert.match(landedTail(snapshot, new Set([cut.repo])) ?? "", /^Older announcements/);
  });
});

describe("landedFailures", () => {
  const whole = { repo: repoSlug("a/whole"), paused: false, truncated: false, doneTruncated: false, landedTruncated: false, issues: [], landed: [] };
  const failing = { ...whole, repo: repoSlug("a/failing"), landedError: "network is unreachable" };

  it("names each project whose announcements could not be read, with why", () => {
    const lines = landedFailures({ ...snapshotOf(), projects: [whole, failing] });
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /^a\/failing: .*network is unreachable/);
  });

  it("says nothing of a failing project the filter hides", () => {
    assert.deepEqual(landedFailures({ ...snapshotOf(), projects: [whole, failing] }, new Set([whole.repo])), []);
  });
});

describe("columnHeading", () => {
  const done = { id: "done" as const, title: "Done" };
  const cut = { repo: repoSlug("a/cut"), paused: false, truncated: false, doneTruncated: true, landedTruncated: false, issues: [], landed: [] };
  const whole = { repo: repoSlug("a/whole"), paused: false, truncated: false, doneTruncated: false, landedTruncated: false, issues: [], landed: [] };

  it("counts a column's cards", () => {
    assert.equal(columnHeading({ id: "in-pr", title: "In PR" }, 2, { ...snapshotOf(), projects: [cut] }), "In PR (2)");
    assert.equal(columnHeading(done, 3, { ...snapshotOf(), projects: [whole] }), "Done (3)");
  });

  it("marks Done's count open-ended when a shown project's closed read was cut off", () => {
    assert.equal(columnHeading(done, 200, { ...snapshotOf(), projects: [whole, cut] }), "Done (200+)");
  });

  it("leaves Done's count exact when the cut project is filtered out", () => {
    const snapshot = { ...snapshotOf(), projects: [whole, cut] };
    assert.equal(columnHeading(done, 3, snapshot, new Set([whole.repo])), "Done (3)");
    assert.equal(columnHeading(done, 200, snapshot, new Set([cut.repo])), "Done (200+)");
  });
});

describe("truncationNotices", () => {
  it("names each project whose read was cut off, and none that was read whole", () => {
    const whole = { repo: repoSlug("a/whole"), paused: false, truncated: false, doneTruncated: false, landedTruncated: false, issues: [], landed: [] };
    const cut = { repo: repoSlug("a/cut"), paused: false, truncated: true, doneTruncated: false, landedTruncated: false, issues: [], landed: [] };
    const failed = { repo: repoSlug("a/failed"), paused: false, error: "boom" };

    const doneCut = { ...whole, repo: repoSlug("a/done-cut"), doneTruncated: true };
    const notices = truncationNotices({ ...snapshotOf(), projects: [whole, cut, doneCut, failed] });

    assert.equal(notices.length, 1);
    assert.match(notices[0]!, /^a\/cut: .*cut off/);
    assert.deepEqual(truncationNotices({ ...snapshotOf(), projects: [whole] }), []);
  });
});

describe("queueNotice", () => {
  it("says the loop is halted when the snapshot is, and nothing otherwise", () => {
    assert.match(queueNotice({ ...snapshotOf(), halted: true })!, /halted.*npm run resume/);
    assert.equal(queueNotice({ ...snapshotOf(), halted: false }), undefined);
  });
});

describe("queueSections", () => {
  const project = (overrides: object) => ({ repo: PILOT, paused: false, issues: [], ...overrides });

  it("lists projects in walk order with verdicts, eligible tickets first, then held ones with the reason", () => {
    const sections = queueSections({
      generatedAt: "now",
      projects: [
        project({ repo: repoSlug("a/idle"), verdict: "no-eligible-tickets" }),
        project({
          repo: repoSlug("a/busy"),
          verdict: "selected",
          queueRank: 0,
          issues: [
            issue({ number: issueNumber(3), supertask: true }),
            issue({ number: issueNumber(2), queuePosition: 1, labels: ["priority:1", "size:S", "turboable"] }),
            issue({ number: issueNumber(1), queuePosition: 0 }),
            issue({ number: issueNumber(4), openBlockers: [{ repo: repoSlug("a/b"), number: issueNumber(9) }] }),
            issue({ number: issueNumber(5), labels: ["needs-grilling"] }),
            issue({ number: issueNumber(7) }),
            issue({ number: issueNumber(8), labels: ["ready-for-agent"] }),
            issue({ number: issueNumber(6), state: "closed" }),
          ],
        }),
        { repo: repoSlug("a/broken"), paused: false, error: "boom" },
      ],
    } as unknown as BoardSnapshot);

    assert.deepEqual(sections.map((section) => section.repo), ["a/busy", "a/idle", "a/broken"]);
    assert.equal(sections[0]?.verdict, "selected next");
    assert.equal(sections[1]?.verdict, "nothing eligible");
    assert.equal(sections[2]?.error, "boom");
    const tickets = sections[0]?.tickets ?? [];
    assert.deepEqual(tickets.map((ticket) => [ticket.number, ticket.reason]), [
      [1, undefined],
      [2, undefined],
      [3, "supertask"],
      [4, "blocked"],
      [5, "needs-grilling"],
      [7, "no triage label"],
      [8, "not selectable"],
    ]);
    assert.equal(tickets[1]?.priority, "1");
    assert.equal(tickets[1]?.size, "S");
    assert.equal(tickets[1]?.turboable, true);
    assert.deepEqual(tickets[3]?.blockers, ["a/b#9"]);
  });

  it("names each holding triage label, and the first of two in the loop's precedence", () => {
    const held = (labels: string[]) => {
      const [section] = queueSections({
        generatedAt: "now",
        projects: [project({ issues: [issue({ labels })] })],
      } as unknown as BoardSnapshot);
      return section?.tickets[0]?.reason;
    };

    for (const label of ["needs-grilling", "ready-for-human", "needs-triage", "needs-info", "parked"]) {
      assert.equal(held([label]), label);
    }
    assert.equal(held(["parked", "needs-info"]), "needs-info");
    assert.equal(held(["needs-triage", "needs-grilling"]), "needs-grilling");
  });

  it("calls a paused project paused", () => {
    const [section] = queueSections({ generatedAt: "now", projects: [project({ paused: true })] } as unknown as BoardSnapshot);
    assert.equal(section?.verdict, "paused");
  });

  it("lists no tickets for a paused project, whose issues the Board tab still shows", () => {
    const open = { number: 1, title: "Open", url: "u", state: "open", labels: ["ready-for-agent"], kind: "implementation", supertask: false };
    const [section] = queueSections({ generatedAt: "now", projects: [project({ paused: true, issues: [open] })] } as unknown as BoardSnapshot);
    assert.deepEqual(section?.tickets, []);
  });
});

describe("readTime", () => {
  const now = new Date(2026, 11, 10, 15, 0, 30);

  it("shows only the local time to the minute when the read is today", () => {
    assert.equal(readTime(new Date(2026, 11, 10, 13, 36, 16, 166).toISOString(), now), "13:36");
  });

  it("adds the local date when the read is not today", () => {
    assert.equal(readTime(new Date(2026, 11, 9, 23, 5).toISOString(), now), "2026-12-09 23:05");
  });
});

describe("supertaskProgress", () => {
  it("says nothing where the counts are unknown, 'no sub-issues' at none, and closed/total otherwise", () => {
    assert.equal(supertaskProgress({ closed: undefined, total: undefined }), "");
    assert.equal(supertaskProgress({ closed: 0, total: 0 }), " no sub-issues");
    assert.equal(supertaskProgress({ closed: 1, total: 4 }), " 1/4 closed");
  });
});

describe("projectColour", () => {
  it("is a fixed colour per project, whatever else is registered", () => {
    assert.equal(projectColour(PILOT), "hsl(165 65% 45%)");
    assert.equal(projectColour(repoSlug("nadav-alon/a")), "hsl(270 65% 45%)");
    assert.equal(projectColour(repoSlug("nadav-alon/b")), "hsl(105 65% 45%)");
  });
});

describe("the Parked toggle's stored state", () => {
  it("restores what was saved, and is off with nothing saved", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
    assert.equal(loadShowParked(storage), false);
    saveShowParked(storage, true);
    assert.equal(loadShowParked(storage), true);
    saveShowParked(storage, false);
    assert.equal(loadShowParked(storage), false);
  });

  it("is off, and does not throw, where storage throws", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    assert.equal(loadShowParked(broken), false);
    assert.doesNotThrow(() => saveShowParked(broken, true));
  });
});

describe("landedDays", () => {
  const OTHER = repoSlug("nadav-alon/other");
  const landed = (number: number, closedAt: Date, supertask = false) => ({
    number: issueNumber(number),
    title: `T${number}`,
    url: `https://github.com/nadav-alon/pilot/issues/${number}`,
    supertask,
    announcement: `About ${number}.`,
    closedAt: closedAt.toISOString(),
  });
  const snapshot: BoardSnapshot = {
    generatedAt: "x",
    halted: false,
    resumeCommand: "npm run resume",
    projects: [
      {
        repo: PILOT,
        paused: false,
        truncated: false,
        doneTruncated: false, landedTruncated: false,
        issues: [],
        landed: [landed(3, new Date(2026, 11, 10, 9, 0), true), landed(1, new Date(2026, 11, 8, 23, 30))],
      },
      { repo: OTHER, paused: false, truncated: false, doneTruncated: false, landedTruncated: false, issues: [], landed: [landed(2, new Date(2026, 11, 10, 14, 0))] },
      { repo: repoSlug("nadav-alon/broken"), paused: false, error: "boom" },
    ],
  };

  it("groups the announcements by local day, newest day and newest entry first, naming project and supertask", () => {
    assert.deepEqual(
      landedDays(snapshot).map(({ day, entries }) => [day, entries.map(({ repo, number, supertask }) => [repo, number, supertask])]),
      [
        ["2026-12-10", [[OTHER, 2, false], [PILOT, 3, true]]],
        ["2026-12-08", [[PILOT, 1, false]]],
      ],
    );
    assert.deepEqual(landedDays(snapshot)[1]?.entries[0], {
      repo: PILOT,
      number: 1,
      title: "T1",
      url: "https://github.com/nadav-alon/pilot/issues/1",
      supertask: false,
      announcement: "About 1.",
    });
  });

  it("is empty where nothing landed", () => {
    assert.deepEqual(landedDays({ ...snapshot, projects: [] }), []);
  });

  it("keeps only the projects the filter shows, every project when it is absent", () => {
    const numbers = (repos?: ReadonlySet<RepoSlug>) => landedDays(snapshot, { repos }).flatMap(({ entries }) => entries.map(({ number }) => number));
    assert.deepEqual(numbers(new Set([OTHER])), [2]);
    assert.deepEqual(numbers(new Set()), []);
    assert.deepEqual(numbers(), [2, 3, 1]);
  });
});

describe("usageMeters", () => {
  const obs = (pct: number, resetsAt: number, observedAt: number) => ({
    usedPercentage: usedPercentage(pct),
    resetsAt: epochSeconds(resetsAt),
    observedAt: epochMilliseconds(observedAt),
  });
  const NOW = Date.parse("2026-12-11T12:00:00Z");
  const at = (offsetMs: number) => Math.floor((NOW + offsetMs) / 1000);
  const H = 3_600_000;
  const M = 60_000;

  it("reads each window's percentage and time to reset", () => {
    const meters = usageMeters(
      {
        fiveHour: obs(42, at(2 * H + 10 * M), NOW),
        weekly: obs(61, at(3 * 24 * H + 4 * H), NOW),
      },
      NOW,
    );
    assert.deepEqual(meters.map((m) => m.text), ["5h 42% · resets 2h10m", "week 61% · resets 3d4h"]);
    assert.deepEqual(meters.map((m) => m.level), ["ok", "ok"]);
  });

  it("goes amber from 75% and red from 90%", () => {
    const level = (usedPercentage: number) =>
      usageMeters({ fiveHour: obs(usedPercentage, at(H), NOW) }, NOW)[0]?.level;
    assert.deepEqual([74, 74.6, 75, 89, 89.6, 90].map(level), ["ok", "warn", "warn", "warn", "critical", "critical"]);
  });

  it("reads a window never observed as a muted dash", () => {
    const [five, week] = usageMeters({ weekly: obs(10, at(H), NOW) }, NOW);
    assert.equal(five?.text, "5h —");
    assert.equal(five?.muted, true);
    assert.equal(week?.muted, false);
    assert.deepEqual(usageMeters(undefined, NOW).map((m) => m.text), ["5h —", "week —"]);
  });

  it("dims an observation older than 15 minutes and says its age", () => {
    const meter = (age: number) =>
      usageMeters({ fiveHour: obs(5, at(H), NOW - age) }, NOW)[0];
    assert.equal(meter(15 * M)?.dimmed, false);
    assert.equal(meter(15 * M)?.age, undefined);
    assert.equal(meter(40 * M)?.dimmed, true);
    assert.equal(meter(40 * M)?.age, "as of 40m ago");
  });

  it("reads a window past its reset as 0% · reset, whatever it last showed", () => {
    const [five] = usageMeters({ fiveHour: obs(95, at(-M), NOW) }, NOW);
    assert.equal(five?.text, "5h 0% · reset");
    assert.equal(five?.level, "ok");
  });
});
