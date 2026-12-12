import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { boardSnapshot, type BoardPorts, type BoardProject } from "./board.ts";
import { summaryTitle } from "./summary.ts";
import {
  NEEDS_REBASE,
  branch,
  announcement,
  announcementComment,
  issueNumber,
  localDay,
  priority,
  pullRequestUrl,
  repoSlug,
  type RepoSlug,
} from "./ports/index.ts";
import { FakeClock, FakeIssueTracker, FakeRepoHost, FakeStore } from "./testing/index.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const SECRET = repoSlug("nadav-alon/secret");

function world() {
  const halted = { value: false };
  const tracker = new FakeIssueTracker();
  const repoHost = new FakeRepoHost();
  const store = new FakeStore();
  const clock = new FakeClock();
  const halt = { engaged: async () => halted.value };
  const ports: BoardPorts = { tracker, repoHost, store, halt, now: () => clock.now() };
  return { tracker, repoHost, store, clock, ports, halted };
}

async function projectOf(ports: BoardPorts, repo: RepoSlug): Promise<BoardProject> {
  const found = (await boardSnapshot(ports)).projects.find((project) => project.repo === repo);
  assert.ok(found && !("error" in found), `${repo} should have been read`);
  return found;
}

describe("boardSnapshot", () => {
  it("says whether the halt is engaged, read afresh each time", async () => {
    const { ports, halted } = world();
    assert.equal((await boardSnapshot(ports)).halted, false);
    halted.value = true;
    assert.equal((await boardSnapshot(ports)).halted, true);
    assert.equal((await boardSnapshot(ports)).resumeCommand, "npm run resume");
  });

  it("still loads the board, with halted unknown, when the halt cannot be read", async () => {
    const { store, ports } = world();
    store.register(PILOT);
    const snapshot = await boardSnapshot({
      ...ports,
      halt: {
        engaged: async () => {
          throw new Error("EACCES");
        },
      },
    });
    assert.equal(snapshot.halted, undefined);
    assert.equal(snapshot.projects.length, 1);
  });

  it("carries every registered project, the paused and private ones too", async () => {
    const { tracker, store, clock, ports } = world();
    store.register(PILOT);
    store.register(SECRET, { paused: true });
    tracker.addEligibleTicket(SECRET, { number: issueNumber(1), title: "Open" });
    const closed = tracker.addEligibleTicket(SECRET, { number: issueNumber(2), title: "Closed" });
    tracker.closeOutOfBand(closed, new Date(clock.now().getTime() - 86_400_000));

    const { projects } = await boardSnapshot(ports);

    assert.deepEqual(
      projects.map((project) => [project.repo, project.paused]),
      [[PILOT, false], [SECRET, true]],
    );
    assert.deepEqual(
      (projects[1] as BoardProject).issues.map(({ number, state }) => [number, state]),
      [[1, "open"], [2, "closed"]],
    );
  });

  it("flags a project whose open read was cut off as truncated, and one whose closed read was cut off as done-truncated", async () => {
    const { tracker, store, ports } = world();
    const [whole, openCut, closedCut] = [repoSlug("a/whole"), repoSlug("a/open-cut"), repoSlug("a/closed-cut")];
    for (const repo of [whole, openCut, closedCut]) store.register(repo);
    tracker.truncateBacklog(openCut);
    tracker.truncateClosedIssues(closedCut);

    assert.equal((await projectOf(ports, whole)).truncated, false);
    assert.equal((await projectOf(ports, whole)).doneTruncated, false);
    assert.equal((await projectOf(ports, openCut)).truncated, true);
    assert.equal((await projectOf(ports, openCut)).doneTruncated, false);
    assert.equal((await projectOf(ports, closedCut)).truncated, false);
    assert.equal((await projectOf(ports, closedCut)).doneTruncated, true);
  });

  it("flags a project whose landed read was cut off on its own, leaving truncated as it was", async () => {
    const { tracker, store, ports } = world();
    const [whole, landedCut] = [repoSlug("a/whole"), repoSlug("a/landed-cut")];
    for (const repo of [whole, landedCut]) store.register(repo);
    tracker.truncateLandedAnnouncements(landedCut);

    assert.equal((await projectOf(ports, whole)).landedTruncated, false);
    assert.equal((await projectOf(ports, landedCut)).landedTruncated, true);
    assert.equal((await projectOf(ports, landedCut)).truncated, false);
  });

  it("still shows a project whose landed read failed, its issues read and the failure named in place of its announcements", async () => {
    const { tracker, store, ports } = world();
    store.register(PILOT);
    tracker.addEligibleTicket(PILOT, { number: issueNumber(1), title: "Open" });
    const failing: BoardPorts = {
      ...ports,
      tracker: {
        listOpenIssues: (repo) => tracker.listOpenIssues(repo),
        listRecentlyClosedIssues: (repo, since) => tracker.listRecentlyClosedIssues(repo, since),
        listSubIssues: (ticket) => tracker.listSubIssues(ticket),
        listLandedAnnouncements: async () => {
          throw new Error("network is unreachable");
        },
      },
    };

    const project = await projectOf(failing, PILOT);

    assert.deepEqual(project.issues.map(({ number }) => number), [1]);
    assert.deepEqual(project.landed, []);
    assert.equal(project.landedError, "network is unreachable");
  });

  it("names no landed error for a project whose landed read succeeded", async () => {
    const { store, ports } = world();
    store.register(PILOT);

    assert.equal((await projectOf(ports, PILOT)).landedError, undefined);
  });

  it("lists the announcements on tickets closed as completed in the last 30 days, newest first, supertasks marked", async () => {
    const { tracker, store, clock, ports } = world();
    store.register(PILOT);
    const daysAgo = (days: number) => new Date(clock.now().getTime() - days * 86_400_000);
    const lone = tracker.addEligibleTicket(PILOT, { number: issueNumber(1), title: "Lone" });
    const epic = tracker.addSupertask(PILOT, { number: issueNumber(2), title: "Epic" });
    const stale = tracker.addEligibleTicket(PILOT, { number: issueNumber(3), title: "Stale" });
    const dropped = tracker.addEligibleTicket(PILOT, { number: issueNumber(4), title: "Dropped" });
    const quiet = tracker.addEligibleTicket(PILOT, { number: issueNumber(5), title: "Quiet" });
    for (const ticket of [lone, epic, stale, dropped]) {
      await tracker.comment(ticket, announcementComment(announcement(`About ${ticket.title}.`)));
    }
    tracker.closeOutOfBand(lone, daysAgo(20));
    tracker.closeOutOfBand(epic, daysAgo(2));
    tracker.closeOutOfBand(stale, daysAgo(31));
    tracker.closeOutOfBand(dropped, daysAgo(1), "not planned");
    tracker.closeOutOfBand(quiet, daysAgo(1));

    const { landed } = await projectOf(ports, PILOT);

    assert.deepEqual(
      landed.map(({ number, title, url, supertask, announcement: text, closedAt }) => ({ number, title, url, supertask, text, closedAt })),
      [
        { number: 2, title: "Epic", url: "https://github.com/nadav-alon/pilot/issues/2", supertask: true, text: "About Epic.", closedAt: daysAgo(2).toISOString() },
        { number: 1, title: "Lone", url: "https://github.com/nadav-alon/pilot/issues/1", supertask: false, text: "About Lone.", closedAt: daysAgo(20).toISOString() },
      ],
    );
  });

  it("shows a paused project's open and recently closed issues, none of them selectable", async () => {
    const { tracker, store, clock, ports } = world();
    store.register(SECRET, { paused: true });
    tracker.addEligibleTicket(SECRET, { number: issueNumber(1), title: "Open" });
    const closed = tracker.addEligibleTicket(SECRET, { number: issueNumber(2), title: "Closed" });
    tracker.closeOutOfBand(closed, new Date(clock.now().getTime() - 86_400_000));

    const secret = await projectOf(ports, SECRET);

    assert.equal(secret.paused, true);
    assert.deepEqual(
      secret.issues.map(({ number, state, queuePosition }) => [number, state, queuePosition]),
      [[1, "open", undefined], [2, "closed", undefined]],
    );
    assert.equal(secret.verdict, undefined);
    assert.equal(secret.queueRank, undefined);
  });

  it("gives the loop's queue order and verdicts, and each ticket's place in its project", async () => {
    const { tracker, store, ports } = world();
    store.register(PILOT);
    store.register(SECRET, { priority: priority(1) });
    tracker.addEligibleTicket(PILOT, { number: issueNumber(1), title: "First" });
    tracker.addEligibleTicket(PILOT, { number: issueNumber(2), title: "Second" });
    tracker.addEligibleTicket(SECRET, { number: issueNumber(1), title: "Prior" });

    const { projects } = await boardSnapshot(ports);
    const [pilot, secret] = projects as BoardProject[];

    assert.equal(secret?.queueRank, 0);
    assert.equal(secret?.verdict, "selected");
    assert.equal(pilot?.queueRank, 1);
    assert.equal(pilot?.verdict, "deferred");
    assert.deepEqual(
      pilot?.issues.map(({ number, queuePosition }) => [number, queuePosition]),
      [[1, 0], [2, 1]],
    );
  });

  it("passes over the tickets worked today, as the loop does", async () => {
    const { tracker, store, clock, ports } = world();
    store.register(PILOT);
    const ticket = tracker.addEligibleTicket(PILOT, { number: issueNumber(1), title: "Done today" });
    store.markWorkedOn(localDay(clock.now()), { repo: PILOT, number: ticket.number });

    const pilot = await projectOf(ports, PILOT);

    assert.equal(pilot.verdict, "already-worked-today");
    assert.equal(pilot.queueRank, undefined);
  });

  it("lists open issues and those closed in the last 7 days, leaving out older ones and summaries", async () => {
    const { tracker, store, clock, ports } = world();
    store.register(PILOT);
    tracker.addIneligibleTicket(PILOT, { number: issueNumber(1), title: "Open" });
    const recent = tracker.addEligibleTicket(PILOT, { number: issueNumber(2), title: "Recent" });
    const stale = tracker.addEligibleTicket(PILOT, { number: issueNumber(3), title: "Stale" });
    const summary = tracker.addIneligibleTicket(PILOT, {
      number: issueNumber(4),
      title: summaryTitle(clock.now()),
    });
    tracker.closeOutOfBand(recent, new Date(clock.now().getTime() - 2 * 86_400_000));
    tracker.closeOutOfBand(stale, new Date(clock.now().getTime() - 8 * 86_400_000));

    const { issues } = await projectOf(ports, PILOT);

    assert.deepEqual(
      issues.map(({ number, state }) => [number, state]),
      [[1, "open"], [2, "closed"]],
    );
    assert.equal(summary.number, 4);
    assert.ok(issues[1]?.closedAt);
    assert.equal(issues[1]?.openBlockers, undefined);
    assert.equal(issues[0]?.url, "https://github.com/nadav-alon/pilot/issues/1");
  });

  it("names a ticket's parent supertask with how many of its sub-issues are closed, and its open blockers across repos", async () => {
    const { tracker, store, ports } = world();
    store.register(PILOT);
    store.register(SECRET);
    const supertask = tracker.addSupertask(PILOT, { number: issueNumber(1), title: "Epic" });
    const done = tracker.addEligibleTicket(PILOT, { number: issueNumber(2), title: "Done", parent: supertask.number });
    const child = tracker.addEligibleTicket(PILOT, { number: issueNumber(3), title: "Child", parent: supertask.number });
    tracker.closeOutOfBand(done);
    const other = tracker.addEligibleTicket(SECRET, { number: issueNumber(9), title: "Other repo" });
    await tracker.blockOnIfOpen(child, other);

    const { issues } = await projectOf(ports, PILOT);
    const open = issues.find(({ number }) => number === child.number);

    assert.deepEqual(open?.parent, { number: 1, title: "Epic" });
    assert.deepEqual(open?.openBlockers, [{ repo: SECRET, number: 9 }]);
    assert.equal(issues.find(({ number }) => number === 1)?.supertask, true);
  });

  it("carries a supertask's own counts, with or without a child", async () => {
    const { tracker, store, ports } = world();
    store.register(PILOT);
    const empty = tracker.addSupertask(PILOT, { number: issueNumber(1), title: "Empty" });
    const full = tracker.addSupertask(PILOT, { number: issueNumber(2), title: "Full" });
    const child = tracker.addEligibleTicket(PILOT, { number: issueNumber(3), title: "Child", parent: full.number });
    tracker.closeOutOfBand(child);

    const { issues } = await projectOf(ports, PILOT);
    const of = (number: number) => issues.find((issue) => issue.number === number);

    assert.deepEqual(of(empty.number)?.subIssueCounts, { closed: 0, total: 0 });
    assert.deepEqual(of(full.number)?.subIssueCounts, { closed: 1, total: 1 });
    assert.equal(of(3)?.subIssueCounts, undefined);
  });

  it("keeps a supertask's counts when all its children closed before the Done window", async () => {
    const { tracker, store, clock, ports } = world();
    store.register(PILOT);
    const supertask = tracker.addSupertask(PILOT, { number: issueNumber(1), title: "Epic" });
    const child = tracker.addEligibleTicket(PILOT, { number: issueNumber(2), title: "Child", parent: supertask.number });
    tracker.closeOutOfBand(child, new Date(clock.now().getTime() - 8 * 86_400_000));

    const { issues } = await projectOf(ports, PILOT);

    assert.equal(issues.some(({ number }) => number === child.number), false);
    assert.deepEqual(issues.find(({ number }) => number === supertask.number)?.subIssueCounts, { closed: 1, total: 1 });
  });

  it("names a parent supertask closed within the Done window", async () => {
    const { tracker, store, ports } = world();
    store.register(PILOT);
    const supertask = tracker.addSupertask(PILOT, { number: issueNumber(1), title: "Epic" });
    const child = tracker.addEligibleTicket(PILOT, { number: issueNumber(2), title: "Child", parent: supertask.number });
    tracker.closeOutOfBand(child);
    tracker.closeOutOfBand(supertask);

    const { issues } = await projectOf(ports, PILOT);

    assert.deepEqual(issues.find(({ number }) => number === 2)?.parent, {
      number: 1,
      title: "Epic",
    });
  });

  it("shows the state of the open pull request an issue is linked to", async () => {
    const { tracker, repoHost, store, ports } = world();
    store.register(PILOT);
    const ticket = tracker.addEligibleTicket(PILOT, { number: issueNumber(5), title: "In a PR" });
    tracker.addEligibleTicket(PILOT, { number: issueNumber(6), title: "Merged elsewhere" });
    repoHost.setPullRequestsClosingIssues(PILOT, [
      {
        number: issueNumber(40),
        state: "open",
        branch: branch("issue-5-in-a-pr"),
        body: "",
        closesIssues: [{ repo: PILOT, number: ticket.number }],
      },
      {
        number: issueNumber(41),
        state: "merged",
        branch: branch("issue-6"),
        body: "",
        closesIssues: [{ repo: PILOT, number: issueNumber(6) }],
      },
    ]);
    const url = pullRequestUrl("https://github.com/nadav-alon/pilot/pull/40");
    repoHost.setPullRequestDraft(url, true);
    repoHost.checksStatus = () => "red";
    await repoHost.labelPullRequest(url, NEEDS_REBASE);

    const { issues } = await projectOf(ports, PILOT);

    assert.deepEqual(issues.find(({ number }) => number === 5)?.pullRequest, {
      url,
      draft: true,
      checks: "red",
      needsRebase: true,
    });
    assert.equal(issues.find(({ number }) => number === 6)?.pullRequest, undefined);
  });

  it("shows a pull request whose read fails as its error, keeping the project's issues", async () => {
    const { tracker, repoHost, store, ports } = world();
    store.register(PILOT);
    const ticket = tracker.addEligibleTicket(PILOT, { number: issueNumber(5), title: "In a PR" });
    repoHost.setPullRequestsClosingIssues(PILOT, [
      {
        number: issueNumber(40),
        state: "open",
        branch: branch("issue-5-in-a-pr"),
        body: "",
        closesIssues: [{ repo: PILOT, number: ticket.number }],
      },
    ]);
    repoHost.checksStatus = () => {
      throw new Error("gh: HTTP 502");
    };

    const { issues } = await projectOf(ports, PILOT);

    assert.deepEqual(issues.find(({ number }) => number === 5)?.pullRequest, {
      url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/40"),
      error: "gh: HTTP 502",
    });
  });

  it("tells the loop's machine tickets from implementations, with the parent each serves", async () => {
    const { tracker, store, ports } = world();
    store.register(PILOT);
    const impl = tracker.addEligibleTicket(PILOT, { number: issueNumber(1), title: "Work" });
    const review = await tracker.createReviewTicket(
      impl,
      pullRequestUrl("https://github.com/nadav-alon/pilot/pull/9"),
    );

    const { issues } = await projectOf(ports, PILOT);
    const shown = issues.find(({ number }) => number === review.number);

    assert.equal(shown?.kind, "review");
    assert.equal(shown?.parent?.number, impl.number);
    assert.equal(issues.find(({ number }) => number === 1)?.kind, "implementation");
  });

  it("shows a project whose read fails with its error, and still answers for the rest", async () => {
    const { tracker, store, ports } = world();
    store.register(PILOT);
    store.register(SECRET);
    tracker.addEligibleTicket(SECRET, { number: issueNumber(1), title: "Fine" });
    const listOpenIssues = tracker.listOpenIssues.bind(tracker);
    tracker.listOpenIssues = async (repo) => {
      if (repo === PILOT) {
        throw new Error("gh: HTTP 502");
      }
      return listOpenIssues(repo);
    };

    const { projects } = await boardSnapshot(ports);

    assert.deepEqual(projects[0], { repo: PILOT, paused: false, error: "gh: HTTP 502" });
    assert.equal((projects[1] as BoardProject).issues.length, 1);
  });

  it("shows a paused project whose read fails as its error, still marked paused", async () => {
    const { tracker, store, ports } = world();
    store.register(SECRET, { paused: true });
    tracker.listOpenIssues = async () => {
      throw new Error("gh: HTTP 502");
    };

    const { projects } = await boardSnapshot(ports);

    assert.deepEqual(projects, [{ repo: SECRET, paused: true, error: "gh: HTTP 502" }]);
  });

  it("reads and never writes", async () => {
    const { tracker, repoHost, store, ports } = world();
    store.register(PILOT);
    tracker.addEligibleTicket(PILOT, { number: issueNumber(1), title: "Work" });

    await boardSnapshot(ports);

    assert.deepEqual(repoHost.comments, []);
    assert.deepEqual(repoHost.labelled, []);
    assert.deepEqual(tracker.handbacks, []);
    assert.deepEqual(tracker.summaries, []);
  });
});
