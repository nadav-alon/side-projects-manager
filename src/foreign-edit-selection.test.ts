import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { invocationSelection } from "./selection.ts";
import {
  issueNumber,
  localDay,
  READY_FOR_AGENT_LABEL,
  READY_FOR_HUMAN_LABEL,
  repoOwner,
  type PullRequestUrl,
} from "./ports/index.ts";
import {
  FROZEN_NOW,
  PILOT,
  fakeInvocationState,
  FakeIssueTracker,
  FakeRepoHost,
  FakeStore,
} from "./testing/index.ts";

const NONE: ReadonlySet<PullRequestUrl> = new Set();
const DEVELOPER = repoOwner(PILOT);
const LABELLED = new Date("2026-01-10T09:00:00Z");
const AFTER = new Date("2026-01-11T09:00:00Z");
const LATER = new Date("2026-01-12T09:00:00Z");

async function setup() {
  const store = new FakeStore();
  const tracker = new FakeIssueTracker();
  store.register(PILOT);
  const ticket = tracker.addEligibleTicket(PILOT, { number: issueNumber(7), title: "Add the thing" });
  tracker.recordReadyLabelled(ticket, LABELLED);
  const state = await store.loadState();
  const { invocation } = fakeInvocationState({ store }, state, localDay(FROZEN_NOW), () => ({}));
  const selection = invocationSelection(
    { tracker, store, repoHost: new FakeRepoHost() },
    new Map(state.projects),
    invocation,
  );
  return { tracker, ticket, selection };
}

describe("selection of a ticket edited after ready-for-agent", () => {
  it("selects a ticket never edited since the label", async () => {
    const { ticket, selection } = await setup();
    assert.deepEqual((await selection.next(NONE))?.ticket, ticket);
  });

  it("selects a ticket whose last edit is the developer's", async () => {
    const { tracker, ticket, selection } = await setup();
    tracker.recordContentEdit(ticket, "stranger", AFTER);
    tracker.recordContentEdit(ticket, DEVELOPER, LATER);
    assert.deepEqual((await selection.next(NONE))?.ticket, ticket);
  });

  it("hands back a ticket another account edited after the label, naming the edit, and starts no run", async () => {
    const { tracker, ticket, selection } = await setup();
    tracker.recordContentEdit(ticket, "stranger", AFTER);

    assert.equal(await selection.next(NONE), undefined);
    assert.equal(tracker.handbacks.length, 1);
    assert.match(tracker.handbacks[0]?.comment ?? "", /@stranger/);
    assert.match(tracker.handbacks[0]?.comment ?? "", /2026-01-11T09:00:00/);
    assert.equal(tracker.carriesLabel(ticket, READY_FOR_HUMAN_LABEL), true);
    assert.equal(tracker.carriesLabel(ticket, READY_FOR_AGENT_LABEL), false);
  });

  it("makes the ticket eligible again once the developer relabels it", async () => {
    const { tracker, ticket, selection } = await setup();
    tracker.recordContentEdit(ticket, "stranger", AFTER);
    tracker.recordReadyLabelled(ticket, LATER);

    assert.deepEqual((await selection.next(NONE))?.ticket, ticket);
    assert.equal(tracker.handbacks.length, 0);
  });

  it("reads no edit history of a ticket the developer opened where nobody else can edit", async () => {
    const { tracker, ticket, selection } = await setup();
    tracker.restrictEditsToDeveloper(PILOT);
    tracker.recordOpenedBy(ticket, DEVELOPER);

    assert.deepEqual((await selection.next(NONE))?.ticket, ticket);
    assert.equal(tracker.editHistoryReads, 0);
  });
});

describe("selection of a ticket someone else opened, in a repo only the developer can edit", () => {
  it("hands it back when its opener edited it after the label", async () => {
    const { tracker, ticket, selection } = await setup();
    tracker.restrictEditsToDeveloper(PILOT);
    tracker.recordOpenedBy(ticket, "stranger");
    tracker.recordContentEdit(ticket, "stranger", AFTER);

    assert.equal(await selection.next(NONE), undefined);
    assert.equal(tracker.editHistoryReads, 1);
    assert.equal(tracker.handbacks.length, 1);
    assert.match(tracker.handbacks[0]?.comment ?? "", /@stranger/);
  });
});
