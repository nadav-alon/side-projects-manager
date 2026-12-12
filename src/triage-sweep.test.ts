import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { issueNumber, repoSlug, type Ticket } from "./ports/index.ts";
import { FakeClock, FakeIssueTracker, FakeTriageJudge } from "./testing/index.ts";
import { triageSweep } from "./triage-sweep.ts";

const PILOT = repoSlug("nadav-alon/pilot");

function world() {
  const tracker = new FakeIssueTracker();
  const triageJudge = new FakeTriageJudge();
  const clock = new FakeClock();
  const sweep = () => triageSweep({ tracker, triageJudge, clock }, PILOT);
  const triage = (number: number, opts?: Parameters<FakeIssueTracker["addNeedsTriageTicket"]>[2]): Ticket =>
    tracker.addNeedsTriageTicket(PILOT, { number: issueNumber(number), title: `Ticket ${number}` }, opts);
  return { tracker, triageJudge, clock, sweep, triage };
}

describe("triageSweep", () => {
  it("makes a forced one-seam ticket ready-for-agent, with a decision comment and an applied line", async () => {
    const w = world();
    const ticket = w.triage(7);
    w.triageJudge.answers(7, { kind: "ready-for-agent", fact: "it names one seam and its acceptance criteria" });

    const outcome = await w.sweep();

    assert.deepEqual(w.tracker.labelsOf(ticket), ["ready-for-agent"]);
    const date = w.clock.now().toISOString().slice(0, 10);
    assert.deepEqual(w.tracker.comments.map(({ comment }) => comment), [
      `Decision (standup, ${date}): ready-for-agent, because it names one seam and its acceptance criteria.`,
    ]);
    assert.deepEqual(
      outcome.applied.map(({ ticket: applied, action, fact }) => [applied.number, action, fact]),
      [[7, "ready-for-agent", "it names one seam and its acceptance criteria"]],
    );
  });

  it("makes a person-only ticket ready-for-human the same way", async () => {
    const w = world();
    const ticket = w.triage(8);
    w.triageJudge.answers(8, { kind: "ready-for-human", fact: "it needs a purchase" });

    const outcome = await w.sweep();

    assert.deepEqual(w.tracker.labelsOf(ticket), ["ready-for-human"]);
    assert.match(w.tracker.comments[0]?.comment ?? "", /^Decision \(standup, \d{4}-\d{2}-\d{2}\): ready-for-human, because it needs a purchase\.$/);
    assert.deepEqual(outcome.applied.map(({ action }) => action), ["ready-for-human"]);
  });

  it("links the blocker a ticket names without an edge, and leaves it needs-triage", async () => {
    const w = world();
    const blocker = w.triage(3);
    const ticket = w.triage(9);
    w.triageJudge.answers(9, { kind: "blocked-by", blocker, fact: "its body says it waits on #3" });

    const outcome = await w.sweep();

    const [candidate] = (await w.tracker.listNeedsTriage(PILOT)).filter(({ ticket: t }) => t.number === 9);
    assert.deepEqual(candidate?.openBlockers, [{ repo: PILOT, number: 3 }]);
    assert.deepEqual(w.tracker.labelsOf(ticket), ["needs-triage"]);
    assert.match(w.tracker.comments[0]?.comment ?? "", /: blocked by nadav-alon\/pilot#3, because its body says it waits on #3\.$/);
    assert.deepEqual(outcome.applied.map(({ action }) => action), ["blocked by nadav-alon/pilot#3"]);
  });

  it("applies no edge to a blocker that is closed or already linked", async () => {
    const w = world();
    const closed = w.triage(3);
    w.tracker.closeOutOfBand(closed);
    w.triage(9);
    w.triageJudge.answers(9, { kind: "blocked-by", blocker: closed, fact: "x" });

    const outcome = await w.sweep();

    assert.deepEqual(outcome.applied, []);
    assert.deepEqual(w.tracker.comments, []);
  });

  it("never grants turboable", async () => {
    const w = world();
    const ticket = w.triage(7);
    w.triageJudge.answers(7, { kind: "ready-for-agent", fact: "one seam" });

    await w.sweep();

    assert.ok(!w.tracker.labelsOf(ticket).includes("turboable"));
  });
});
