import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

import { issueNumber, login, pullRequestLabel, pullRequestUrl, repoOwner, repoSlug, type Ticket } from "./ports/index.ts";
import { FakeIssueTracker } from "./testing/fake-issue-tracker.ts";
import { FakeRepoHost } from "./testing/fake-repo-host.ts";
import { gatherWaitingList, type WaitingTicket } from "./waiting-list.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const ATLAS = repoSlug("nadav-alon/atlas");

/** `ticket` as the waiting list reports one the repo's owner opened. */
function byOwner(ticket: Ticket): WaitingTicket {
  return { ...ticket, author: login(repoOwner(ticket.repo)), byDeveloper: true };
}

describe("gatherWaitingList", () => {
  it("reports each project's open pull requests, with draft, mergeability and labels", async () => {
    const tracker = new FakeIssueTracker();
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

    const waiting = await gatherWaitingList({ tracker, repoHost }, [PILOT, ATLAS]);

    assert.deepEqual(waiting.map(({ repo, pullRequests }) => ({ repo, pullRequests })), [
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

  it("reports each project's open issues under the triage label they carry", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const ready = tracker.addEligibleTicket(PILOT, { number: issueNumber(1), title: "Ready" });
    const human = tracker.addIneligibleTicket(PILOT, { number: issueNumber(2), title: "Human" });
    const triage = tracker.addIneligibleTicket(PILOT, { number: issueNumber(3), title: "Triage" });
    tracker.removeLabel(triage, "ready-for-human");
    tracker.addLabel(triage, "needs-triage");
    const grilling = tracker.addIneligibleTicket(PILOT, { number: issueNumber(4), title: "Grilling" });
    tracker.removeLabel(grilling, "ready-for-human");
    tracker.addLabel(grilling, "needs-grilling");
    const bare = tracker.addEligibleTicket(PILOT, { number: issueNumber(5), title: "Bare" });
    tracker.removeLabel(bare, "ready-for-agent");
    const plain = tracker.addEligibleTicket(PILOT, { number: issueNumber(6), title: "Plain" });
    tracker.removeLabel(plain, "ready-for-agent");
    tracker.addLabel(plain, "enhancement");
    tracker.addEligibleTicket(ATLAS, { number: issueNumber(1), title: "Elsewhere" });

    const waiting = await gatherWaitingList({ tracker, repoHost }, [PILOT, ATLAS]);

    assert.deepEqual(waiting[0]?.issuesByLabel, {
      "needs-triage": [byOwner(triage)],
      "needs-info": [],
      "needs-grilling": [byOwner(grilling)],
      "ready-for-agent": [byOwner(ready)],
      "ready-for-human": [byOwner(human)],
    });
    // `plain` is an enhancement with no parent, so it reads back announceable.
    assert.deepEqual(waiting[0]?.unlabelled, [byOwner(bare), byOwner({ ...plain, announceable: true })]);
    assert.deepEqual(waiting[1]?.issuesByLabel["ready-for-agent"]?.map(({ title }) => title), ["Elsewhere"]);
  });

  it("names each ticket's author, and marks one the developer did not open", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const own = tracker.addNeedsTriageTicket(PILOT, { number: issueNumber(1), title: "Own" });
    const stranger = tracker.addNeedsTriageTicket(PILOT, { number: issueNumber(2), title: "Stranger's" }, { author: "someone-else" });

    const [waiting] = await gatherWaitingList({ tracker, repoHost }, [PILOT]);

    assert.deepEqual(waiting?.issuesByLabel["needs-triage"], [
      byOwner(own),
      { ...stranger, author: login("someone-else"), byDeveloper: false },
    ]);
  });

  it("reads a ticket with no author as not the developer's, and an owner's login in another case as the developer's", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const gone = tracker.addNeedsTriageTicket(PILOT, { number: issueNumber(1), title: "Gone" });
    tracker.setAuthor(gone, null);
    const shouted = tracker.addNeedsTriageTicket(PILOT, { number: issueNumber(2), title: "Shouted" });
    tracker.setAuthor(shouted, repoOwner(PILOT).toUpperCase());

    const [waiting] = await gatherWaitingList({ tracker, repoHost }, [PILOT]);

    assert.deepEqual(waiting?.issuesByLabel["needs-triage"], [
      { ...gone, author: null, byDeveloper: false },
      { ...shouted, author: login(repoOwner(PILOT).toUpperCase()), byDeveloper: true },
    ]);
  });

  it("carries the author on a blocked ticket and on its unready blocker", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const root = tracker.addIneligibleTicket(PILOT, { number: issueNumber(1), title: "Root" });
    const blocked = tracker.addEligibleTicket(PILOT, {
      number: issueNumber(2),
      title: "Blocked",
      openBlockerNumbers: [root.number],
    });
    tracker.setAuthor(root, "someone-else");
    tracker.setAuthor(blocked, "someone-else");

    const [waiting] = await gatherWaitingList({ tracker, repoHost }, [PILOT]);

    const stranger = { author: login("someone-else"), byDeveloper: false };
    assert.deepEqual(
      waiting?.blockedTickets.map(({ ticket: { number, author, byDeveloper } }) => ({ number, author, byDeveloper })),
      [{ number: blocked.number, ...stranger }],
    );
    assert.deepEqual(
      waiting?.unreadyBlockers.map(({ ticket: { number, author, byDeveloper } }) => ({ number, author, byDeveloper })),
      [{ number: root.number, ...stranger }],
    );
  });

  it("names the open blockers of each ready-for-agent ticket, with their repo, and not a closed one", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const open = tracker.addIneligibleTicket(PILOT, { number: issueNumber(1), title: "Open" });
    const closed = tracker.addIneligibleTicket(PILOT, { number: issueNumber(2), title: "Closed" });
    const elsewhere = tracker.addIneligibleTicket(ATLAS, { number: issueNumber(7), title: "Elsewhere" });
    const blocked = tracker.addEligibleTicket(PILOT, {
      number: issueNumber(3),
      title: "Blocked",
      openBlockerNumbers: [open.number, closed.number],
    });
    await tracker.blockOnIfOpen(blocked, elsewhere);
    tracker.addEligibleTicket(PILOT, { number: issueNumber(4), title: "Free" });
    tracker.closeOutOfBand(closed);

    const [waiting] = await gatherWaitingList({ tracker, repoHost }, [PILOT]);

    assert.deepEqual(
      waiting?.blockedTickets.map(({ ticket, blockers }) => ({ number: ticket.number, blockers })),
      [
        {
          number: blocked.number,
          blockers: [
            { repo: PILOT, number: open.number },
            { repo: ATLAS, number: elsewhere.number },
          ],
        },
      ],
    );
  });

  it("lists an open blocker that is not ready-for-agent with its labels and its own blockers", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    const root = tracker.addIneligibleTicket(PILOT, { number: issueNumber(1), title: "Root" });
    const grilling = tracker.addIneligibleTicket(PILOT, {
      number: issueNumber(2),
      title: "Grilling",
      openBlockerNumbers: [root.number],
    });
    tracker.removeLabel(grilling, "ready-for-human");
    tracker.addLabel(grilling, "needs-grilling");
    tracker.addEligibleTicket(PILOT, {
      number: issueNumber(3),
      title: "Blocked",
      openBlockerNumbers: [grilling.number],
    });
    tracker.addIneligibleTicket(PILOT, { number: issueNumber(4), title: "Unrelated" });

    const [waiting] = await gatherWaitingList({ tracker, repoHost }, [PILOT]);

    assert.deepEqual(
      waiting?.unreadyBlockers.map(({ ticket, labels, blockers }) => ({ number: ticket.number, labels, blockers })),
      [
        { number: root.number, labels: ["ready-for-human"], blockers: [] },
        { number: grilling.number, labels: ["needs-grilling"], blockers: [{ repo: PILOT, number: root.number }] },
      ],
    );
  });

  it("says when a project's open issues were read only in part", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    tracker.truncateBacklog(PILOT);

    const waiting = await gatherWaitingList({ tracker, repoHost }, [PILOT, ATLAS]);

    assert.deepEqual(waiting.map(({ truncated }) => truncated), [true, false]);
  });

  it("leaves out a project whose gather fails, and carries on with the rest", async () => {
    const tracker = new FakeIssueTracker();
    const repoHost = new FakeRepoHost();
    repoHost.mergeStatus = () => {
      throw new Error("refused");
    };
    repoHost.setOpenPullRequests(PILOT, [
      { url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/3"), labels: [] },
    ]);
    const warn = mock.method(console, "warn", () => {});

    const waiting = await gatherWaitingList({ tracker, repoHost }, [PILOT, ATLAS]);

    assert.deepEqual(waiting.map(({ repo }) => repo), [ATLAS]);
    assert.equal(warn.mock.callCount(), 1);
    warn.mock.restore();
  });
});
