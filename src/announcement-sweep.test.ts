import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { announcementSweep, FIRST_SWEEP_DAYS, RETRY_DAYS } from "./announcement-sweep.ts";
import { invocationState } from "./invocation-state.ts";
import {
  announcement,
  announcementComment,
  branch,
  day,
  issueNumber,
  repoSlug,
  type ClosingPullRequest,
  type Ticket,
} from "./ports/index.ts";
import { FakeAnnouncementJudge, FakeClock, FakeIssueTracker, FakeRepoHost, FakeStore } from "./testing/index.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const DAY_MS = 24 * 60 * 60 * 1000;

function world() {
  const clock = new FakeClock();
  const tracker = new FakeIssueTracker();
  const repoHost = new FakeRepoHost();
  const judge = new FakeAnnouncementJudge();
  const store = new FakeStore();
  const state = invocationState({ store }, { projects: new Map() }, day("2026-12-11"), () => ({}));
  const ago = (days: number) => new Date(clock.now().getTime() - days * DAY_MS);
  const sweep = () => announcementSweep({ tracker, repoHost, judge, clock }, state, PILOT);
  const posted = () => tracker.comments.map(({ ticket, comment }) => [ticket.number, comment]);
  /** A closed `enhancement` ticket with no parent. */
  const enhancement = (number: number, closedDaysAgo = 1): Ticket => {
    const ticket = tracker.addIneligibleTicket(PILOT, { number: issueNumber(number), title: `Ticket ${number}` });
    tracker.addLabel(ticket, "enhancement");
    tracker.closeOutOfBand(ticket, ago(closedDaysAgo));
    return ticket;
  };
  return { clock, tracker, repoHost, judge, state, store, ago, sweep, posted, enhancement };
}

function closing(ticket: Ticket, body: string): ClosingPullRequest {
  return {
    number: issueNumber(900),
    state: "merged",
    branch: branch("work"),
    body,
    closesIssues: [{ repo: ticket.repo, number: ticket.number }],
  };
}

describe("announcementSweep", () => {
  it("posts the announcement the judge writes for a completed enhancement ticket with no parent", async () => {
    const w = world();
    const ticket = w.enhancement(7);
    w.judge.writes(7, announcement("Search is faster."));

    const outcome = await w.sweep();

    assert.deepEqual(w.posted(), [[7, announcementComment(announcement("Search is faster."))]]);
    assert.equal(w.judge.judged[0]?.ticket.number, ticket.number);
    assert.deepEqual([outcome.judged, outcome.posted], [1, 1]);
  });

  it("posts nothing when the judge writes none", async () => {
    const w = world();
    w.enhancement(7);

    const outcome = await w.sweep();

    assert.deepEqual(w.posted(), []);
    assert.deepEqual([outcome.judged, outcome.posted], [1, 0]);
  });

  it("gives a closed supertask one, the judge told it is a supertask", async () => {
    const w = world();
    const supertask = w.tracker.addSupertask(PILOT, { number: issueNumber(40), title: "Big" });
    w.tracker.closeOutOfBand(supertask, w.ago(2));
    w.judge.writes(40, announcement("Everything is better."));

    await w.sweep();

    assert.equal(w.judge.judged[0]?.ticket.supertask, true);
    assert.deepEqual(w.posted().map(([number]) => number), [40]);
  });

  it("never judges a sub-issue, another kind, a ticket closed as not planned, or one already announced", async () => {
    const w = world();
    const parent = w.tracker.addSupertask(PILOT, { number: issueNumber(40), title: "Big" });
    const child = w.tracker.addIneligibleTicket(PILOT, { number: issueNumber(41), title: "Part", parent: parent.number });
    w.tracker.addLabel(child, "enhancement");
    w.tracker.closeOutOfBand(child, w.ago(1));
    const bug = w.tracker.addIneligibleTicket(PILOT, { number: issueNumber(42), title: "Bug" });
    w.tracker.addLabel(bug, "bug");
    w.tracker.closeOutOfBand(bug, w.ago(1));
    const dropped = w.tracker.addIneligibleTicket(PILOT, { number: issueNumber(43), title: "Dropped" });
    w.tracker.addLabel(dropped, "enhancement");
    w.tracker.closeOutOfBandAsNotPlanned(dropped, w.ago(1));
    const announced = w.enhancement(44);
    await w.tracker.comment(announced, announcementComment(announcement("Already said.")));

    await w.sweep();

    assert.deepEqual(w.judge.judged, []);
  });

  it("skips a ticket whose closing pull request records a run's verdict, even none", async () => {
    const w = world();
    const judgedByRun = w.enhancement(7);
    const unjudged = w.enhancement(8);
    w.repoHost.setPullRequestsClosingIssues(PILOT, [
      closing(judgedByRun, "Closes #7\n\n📣 Announcement\nnone"),
      closing(unjudged, "Closes #8"),
    ]);

    await w.sweep();

    assert.deepEqual(w.judge.judged.map(({ ticket }) => ticket.number), [8]);
  });

  it("hands the judge the ticket's closing pull request body", async () => {
    const w = world();
    const ticket = w.enhancement(7);
    w.repoHost.setPullRequestsClosingIssues(PILOT, [closing(ticket, "Closes #7")]);

    await w.sweep();

    assert.equal(w.judge.judged[0]?.pullRequestBody, "Closes #7");
  });

  it("reaches 30 days back on the first sweep and not beyond", async () => {
    const w = world();
    w.enhancement(7, FIRST_SWEEP_DAYS - 1);
    w.enhancement(8, FIRST_SWEEP_DAYS + 1);

    await w.sweep();

    assert.deepEqual(w.judge.judged.map(({ ticket }) => ticket.number), [7]);
  });

  it("advances the watermark so the next sweep does not judge the same ticket again", async () => {
    const w = world();
    w.enhancement(7);

    await w.sweep();
    await w.sweep();

    assert.equal(w.judge.judged.length, 1);
    assert.deepEqual(w.state.projectStates().get(PILOT)?.announcementWatermark, w.clock.now());
  });

  it("holds the watermark at a ticket the judge failed on, so the next sweep tries it again", async () => {
    const w = world();
    w.enhancement(7, 1.5);
    w.enhancement(8, 1);
    w.judge.failsOn(7);

    const outcome = await w.sweep();
    await w.sweep();

    assert.match(outcome.error ?? "", /#7/);
    assert.deepEqual(w.judge.judged.map(({ ticket }) => ticket.number), [7, 8, 7, 8]);
  });

  it("gives up on a ticket that failed and closed more than RETRY_DAYS ago, so it cannot pin the watermark", async () => {
    const w = world();
    w.enhancement(7, RETRY_DAYS + 1);
    w.enhancement(8, 1);
    w.judge.failsOn(7);

    await w.sweep();
    await w.sweep();

    assert.deepEqual(w.judge.judged.map(({ ticket }) => ticket.number), [7, 8]);
  });

  it("continues from the last ticket read when the read was cut off, so none are skipped", async () => {
    const w = world();
    w.enhancement(7, 5);
    w.enhancement(8, 4);
    w.enhancement(9, 3);
    w.tracker.limitAnnouncementReads(PILOT, 2);

    await w.sweep();
    assert.deepEqual(w.judge.judged.map(({ ticket }) => ticket.number), [7, 8]);
    w.tracker.limitAnnouncementReads(PILOT, 10);
    await w.sweep();

    assert.deepEqual(w.judge.judged.map(({ ticket }) => ticket.number), [7, 8, 8, 9]);
  });
});
