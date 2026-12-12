import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FakeIssueTracker } from "./testing/fake-issue-tracker.ts";
import { FakeRepoHost } from "./testing/fake-repo-host.ts";
import { issueNumber, repoSlug } from "./ports/index.ts";
import type { Ticket } from "./ports/index.ts";
import { fileReviewFindings } from "./review-filing.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const REVIEW: Ticket = { repo: PILOT, number: issueNumber(9), title: "UX review", uxReview: true };

const REPORT = [
  "### Finding 1: Button too small",
  "- Screen: /home",
  "### Finding 2: Token off",
  "- Screen: /",
  "- Repo: household-ui",
].join("\n");

function setup() {
  const tracker = new FakeIssueTracker();
  tracker.addEligibleTicket(PILOT, { number: REVIEW.number, title: REVIEW.title });
  return { tracker, ports: { tracker, repoHost: new FakeRepoHost() } };
}

describe("fileReviewFindings", () => {
  it("files each finding where it belongs and closes the review with a comment linking them", async () => {
    const { tracker, ports } = setup();

    const result = await fileReviewFindings(ports, REVIEW, { kind: "ux-review-finished", output: REPORT });

    assert.deepEqual(
      tracker.findingTickets.map((f) => f.ticket.repo),
      [PILOT, repoSlug("nadav-alon/household-ui")],
    );
    assert.ok(tracker.findingTickets.every((f) => f.body.includes(`Found by review ${PILOT}#9.`)));
    assert.equal(tracker.closedFiledReviewTickets.length, 1);
    for (const { ticket } of tracker.findingTickets) {
      assert.ok(tracker.closedFiledReviewTickets[0]?.comment.includes(`${ticket.repo}#${ticket.number}`));
    }
    assert.equal(result.filed?.length, 2);
    assert.ok(tracker.findingTickets.every((f) => !tracker.carriesLabel(f.ticket, "pkg:ui")));
    assert.deepEqual(tracker.handbacks, []);
  });

  it("files a kit finding of a household review in household itself with pkg:ui", async () => {
    const household = repoSlug("nadav-alon/household");
    const review: Ticket = { repo: household, number: issueNumber(4), title: "UX review", uxReview: true };
    const tracker = new FakeIssueTracker();
    tracker.addEligibleTicket(household, { number: review.number, title: review.title });

    await fileReviewFindings({ tracker, repoHost: new FakeRepoHost() }, review, { kind: "ux-review-finished", output: REPORT });

    assert.deepEqual(
      tracker.findingTickets.map((f) => f.ticket.repo),
      [household, household],
    );
    const [project, kit] = tracker.findingTickets.map((f) => f.ticket);
    assert.ok(project !== undefined && kit !== undefined);
    assert.ok(!tracker.carriesLabel(project, "pkg:ui"));
    assert.ok(tracker.carriesLabel(kit, "pkg:ui"));
  });

  it("hands the ticket back as before when the report cannot be read", async () => {
    const { tracker, ports } = setup();

    const result = await fileReviewFindings(ports, REVIEW, { kind: "design-review-finished", output: "" });

    assert.equal(result.filed, undefined);
    assert.equal(tracker.findingTickets.length, 0);
    assert.equal(tracker.handbacks.length, 1);
  });

  it("notes what it filed and hands back when the close fails", async () => {
    const { tracker, ports } = setup();
    tracker.closeFiledReviewFailure = "boom";

    const result = await fileReviewFindings(ports, REVIEW, { kind: "ux-review-finished", output: REPORT });

    assert.equal(tracker.handbacks.length, 1);
    assert.equal(result.filed, undefined);
    assert.ok(tracker.comments[0]?.comment.includes("boom"));
  });
});
