import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  hasBlockingDiscovery,
  isAgentBrief,
  referencedIssueIn,
  routeDiscoveries,
  routeRunDiscoveries,
} from "./discovery-routing.ts";
import {
  ENHANCEMENT_LABEL,
  NEEDS_TRIAGE_LABEL,
  READY_DISCOVERY_LABEL,
  READY_FOR_AGENT_LABEL,
  issueNumber,
  pullRequestUrl,
  repoSlug,
  type Discovery,
} from "./ports/index.ts";
import { AGENT_BRIEF_BODY, FakeIssueTracker, PILOT } from "./testing/index.ts";

function implementation() {
  return { number: issueNumber(7), title: "Add the thing" };
}

function discovery(overrides: Partial<Discovery> = {}): Discovery {
  return {
    kind: "clarification",
    title: "What #7 means by 'the thing'",
    body: "I read it as the button, not the menu.",
    ...overrides,
  };
}

describe("routeDiscoveries", () => {
  it("comments on the target for a correction or a clarification", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const correction = discovery({ kind: "correction", title: "The ticket names the wrong file" });
    const clarification = discovery({ kind: "clarification" });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [correction, clarification]);

    assert.equal(routing.filed.length, 2);
    assert.ok(routing.filed.every((filed) => filed.action === "commented"));
    assert.equal(tracker.comments.length, 2);
    assert.match(tracker.comments[0]?.comment ?? "", /The ticket names the wrong file/);
    assert.match(tracker.comments[0]?.comment ?? "", /Discovered while working #7/);
  });

  it("opens a discovered ticket that blocks the target for a prerequisite", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const prerequisite = discovery({
      kind: "prerequisite",
      title: "Needs the widget port first",
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [prerequisite]);

    assert.equal(routing.filed.length, 1);
    const [filed] = routing.filed;
    assert.equal(filed?.action, "discovered-ticket");
    assert.equal(tracker.discoveredTickets.length, 1);
    assert.equal(tracker.discoveredTickets[0]?.blocking, true);
  });

  it("blocks the named existing issue directly, with no new ticket, when a prerequisite names one that is open", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const blocker = tracker.addEligibleTicket(PILOT, {
      number: issueNumber(9),
      title: "The widget port",
    });
    const prerequisite = discovery({
      kind: "prerequisite",
      title: "Needs the widget port first",
      body: `There is no widget port yet.\n\nBlocked on: #${blocker.number}.`,
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [prerequisite]);

    assert.equal(routing.filed.length, 1);
    const [filed] = routing.filed;
    assert.equal(filed?.action, "blocked-on-existing");
    assert.equal(filed?.action === "blocked-on-existing" ? filed.blocker.number : undefined, 9);
    assert.equal(tracker.discoveredTickets.length, 0);
    const { issues } = await tracker.listOpenIssues(PILOT);
    const found = issues.find((issue) => issue.ticket.number === ticket.number);
    assert.deepEqual(found?.openBlockerNumbers, [blocker.number]);
    assert.equal(tracker.comments.length, 1);
    assert.match(tracker.comments[0]?.comment ?? "", /Blocked on nadav-alon\/pilot#9 until it closes\./);
  });

  it("names another project's issue when a prerequisite's body gives owner/repo#n, and blocks it there", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const blocker = tracker.addEligibleTicket(repoSlug("nadav-alon/data-platform"), {
      number: issueNumber(9),
      title: "The upstream migration",
    });
    const prerequisite = discovery({
      kind: "prerequisite",
      body: "Blocked on: nadav-alon/data-platform#9.",
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [prerequisite]);

    const [filed] = routing.filed;
    assert.equal(filed?.action, "blocked-on-existing");
    assert.equal(tracker.discoveredTickets.length, 0);
    const { issues } = await tracker.listOpenIssues(PILOT);
    const found = issues.find((issue) => issue.ticket.number === ticket.number);
    assert.equal(found?.ticket.openBlockers, 1);
    assert.deepEqual(found?.openBlockerNumbers, []);
    assert.equal(blocker.repo, "nadav-alon/data-platform");
  });

  it("falls back to opening a discovered ticket when the named issue is closed", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const blocker = tracker.addEligibleTicket(PILOT, {
      number: issueNumber(9),
      title: "The widget port",
    });
    tracker.closeOutOfBand(blocker);
    const prerequisite = discovery({
      kind: "prerequisite",
      body: `Blocked on: #${blocker.number}.`,
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [prerequisite]);

    const [filed] = routing.filed;
    assert.equal(filed?.action, "discovered-ticket");
    assert.equal(tracker.discoveredTickets.length, 1);
    assert.equal(tracker.discoveredTickets[0]?.blocking, true);
  });

  it("falls back to opening a discovered ticket when the named issue does not exist", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const prerequisite = discovery({
      kind: "prerequisite",
      body: "Blocked on: #999.",
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [prerequisite]);

    const [filed] = routing.filed;
    assert.equal(filed?.action, "discovered-ticket");
    assert.equal(tracker.discoveredTickets.length, 1);
    assert.equal(tracker.discoveredTickets[0]?.blocking, true);
  });

  it("falls back to opening a discovered ticket when a prerequisite names no issue at all", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const prerequisite = discovery({
      kind: "prerequisite",
      body: "There is no widget port to build against yet.",
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [prerequisite]);

    const [filed] = routing.filed;
    assert.equal(filed?.action, "discovered-ticket");
    assert.equal(tracker.discoveredTickets.length, 1);
  });

  it("opens a discovered ticket with no edge for a suggestion", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const suggestion = discovery({ kind: "suggestion", title: "Worth adding a retry" });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [suggestion]);

    assert.equal(routing.filed.length, 1);
    assert.equal(tracker.discoveredTickets[0]?.blocking, false);
  });

  it("files only the first suggestion, dropping and counting the rest", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const suggestions = [
      discovery({ kind: "suggestion", title: "First" }),
      discovery({ kind: "suggestion", title: "Second" }),
      discovery({ kind: "suggestion", title: "Third" }),
    ];

    const routing = await routeDiscoveries(tracker, ticket, ticket, suggestions);

    assert.equal(routing.filed.length, 1);
    assert.equal(tracker.discoveredTickets.length, 1);
    assert.equal(tracker.discoveredTickets[0]?.title, "First");
    assert.equal(routing.suggestionsDropped, 2);
  });

  it("never caps clarifications", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const clarifications = [discovery(), discovery(), discovery()];

    const routing = await routeDiscoveries(tracker, ticket, ticket, clarifications);

    assert.equal(routing.filed.length, 3);
    assert.equal(routing.suggestionsDropped, 0);
  });

  it("does not spend the suggestion cap on a refused first suggestion, so the next one is filed", async (t) => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const realCreateDiscoveredTicket = tracker.createDiscoveredTicket.bind(tracker);
    let calls = 0;
    t.mock.method(tracker, "createDiscoveredTicket", async (...args: Parameters<typeof tracker.createDiscoveredTicket>) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("the tracker refused the ticket");
      }
      return realCreateDiscoveredTicket(...args);
    });
    const suggestions = [
      discovery({ kind: "suggestion", title: "First" }),
      discovery({ kind: "suggestion", title: "Second" }),
    ];

    const routing = await routeDiscoveries(tracker, ticket, ticket, suggestions);

    assert.equal(routing.refused.length, 1);
    assert.equal(routing.refused[0]?.discovery.title, "First");
    assert.equal(routing.filed.length, 1);
    assert.equal(routing.filed[0]?.discovery.title, "Second");
    assert.equal(routing.suggestionsDropped, 0);
  });

  it("reports a refused write without stopping the rest", async (t) => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    let calls = 0;
    t.mock.method(tracker, "comment", async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("the tracker refused the comment");
      }
    });
    const discoveries = [
      discovery({ title: "First" }),
      discovery({ title: "Second" }),
    ];

    const routing = await routeDiscoveries(tracker, ticket, ticket, discoveries);

    assert.equal(routing.refused.length, 1);
    assert.match(routing.refused[0]?.reason ?? "", /refused the comment/);
    assert.equal(routing.filed.length, 1);
    assert.equal(routing.filed[0]?.discovery.title, "Second");
  });

  it("opens a ready prerequisite's ticket ready-for-agent when its body reads as an agent brief, and still blocks the target", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const prerequisite = discovery({
      kind: "prerequisite",
      title: "Needs the widget port first",
      body: AGENT_BRIEF_BODY,
      ready: true,
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [prerequisite]);

    const [filed] = routing.filed;
    assert.equal(filed?.action, "discovered-ticket");
    const opened = filed?.action === "discovered-ticket" ? filed.ticket : undefined;
    assert.ok(opened);
    assert.equal(tracker.carriesLabel(opened, READY_FOR_AGENT_LABEL), true);
    assert.equal(tracker.carriesLabel(opened, NEEDS_TRIAGE_LABEL), false);
    assert.equal(tracker.carriesLabel(opened, ENHANCEMENT_LABEL), true);
    assert.equal(tracker.discoveredTickets[0]?.blocking, true);
  });

  it("opens a ready suggestion's ticket ready-for-agent the same way", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const suggestion = discovery({
      kind: "suggestion",
      title: "Worth adding a retry",
      body: AGENT_BRIEF_BODY,
      ready: true,
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [suggestion]);

    const [filed] = routing.filed;
    const opened = filed?.action === "discovered-ticket" ? filed.ticket : undefined;
    assert.ok(opened);
    assert.equal(tracker.carriesLabel(opened, READY_FOR_AGENT_LABEL), true);
  });

  it("falls back to needs-triage when a ready discovery's body does not read as an agent brief", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const suggestion = discovery({
      kind: "suggestion",
      title: "Worth adding a retry",
      body: "Just a plain suggestion, no sections at all.",
      ready: true,
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [suggestion]);

    const [filed] = routing.filed;
    const opened = filed?.action === "discovered-ticket" ? filed.ticket : undefined;
    assert.ok(opened);
    assert.equal(tracker.carriesLabel(opened, NEEDS_TRIAGE_LABEL), true);
    assert.equal(tracker.carriesLabel(opened, READY_FOR_AGENT_LABEL), false);
  });

  it("falls back to needs-triage when the run's own ticket was itself born from a ready discovery", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    tracker.addLabel(ticket, READY_DISCOVERY_LABEL);
    const { issues } = await tracker.listOpenIssues(PILOT);
    const bornReady = issues.find((issue) => issue.ticket.number === ticket.number)?.ticket;
    assert.ok(bornReady !== undefined);
    assert.equal(bornReady.readyDiscovery, true);
    const suggestion = discovery({
      kind: "suggestion",
      title: "Worth adding a retry",
      body: AGENT_BRIEF_BODY,
      ready: true,
    });

    const routing = await routeDiscoveries(tracker, bornReady, bornReady, [suggestion]);

    const [filed] = routing.filed;
    const opened = filed?.action === "discovered-ticket" ? filed.ticket : undefined;
    assert.ok(opened);
    assert.equal(tracker.carriesLabel(opened, NEEDS_TRIAGE_LABEL), true);
    assert.equal(tracker.carriesLabel(opened, READY_FOR_AGENT_LABEL), false);
  });

  it("falls back to needs-triage when a review run's discovery lands on an implementation ticket born from a ready discovery", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    tracker.addLabel(ticket, READY_DISCOVERY_LABEL);
    const { issues } = await tracker.listOpenIssues(PILOT);
    const bornReady = issues.find((issue) => issue.ticket.number === ticket.number)?.ticket;
    assert.ok(bornReady !== undefined);
    const reviewTicket = await tracker.createReviewTicket(
      bornReady,
      pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
    );
    const suggestion = discovery({
      kind: "suggestion",
      title: "Worth adding a retry",
      body: AGENT_BRIEF_BODY,
      ready: true,
    });

    const routing = await routeDiscoveries(tracker, reviewTicket, bornReady, [suggestion]);

    const [filed] = routing.filed;
    const opened = filed?.action === "discovered-ticket" ? filed.ticket : undefined;
    assert.ok(opened);
    assert.equal(tracker.carriesLabel(opened, NEEDS_TRIAGE_LABEL), true);
    assert.equal(tracker.carriesLabel(opened, READY_FOR_AGENT_LABEL), false);
  });

  it("ignores ready on a correction or a clarification: both still become comments", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const correction = discovery({
      kind: "correction",
      title: "The ticket names the wrong file",
      body: AGENT_BRIEF_BODY,
      ready: true,
    });
    const clarification = discovery({ body: AGENT_BRIEF_BODY, ready: true });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [correction, clarification]);

    assert.ok(routing.filed.every((filed) => filed.action === "commented"));
    assert.equal(tracker.discoveredTickets.length, 0);
  });
});

describe("isAgentBrief", () => {
  it("accepts a body naming all four sections", () => {
    assert.equal(isAgentBrief(AGENT_BRIEF_BODY), true);
  });

  it("accepts British spelling of behaviour", () => {
    const body = [
      "Current behaviour: nothing happens.",
      "Desired behaviour: it should retry.",
      "Acceptance criteria: retries three times.",
      "Out of scope: backoff.",
    ].join("\n\n");
    assert.equal(isAgentBrief(body), true);
  });

  it("rejects a body missing any one section", () => {
    assert.equal(
      isAgentBrief([
        "Desired behavior: it should retry.",
        "Acceptance criteria: retries three times.",
        "Out of scope: backoff.",
      ].join("\n\n")),
      false,
    );
    assert.equal(
      isAgentBrief([
        "Current behavior: nothing happens.",
        "Acceptance criteria: retries three times.",
        "Out of scope: backoff.",
      ].join("\n\n")),
      false,
    );
    assert.equal(
      isAgentBrief([
        "Current behavior: nothing happens.",
        "Desired behavior: it should retry.",
        "Out of scope: backoff.",
      ].join("\n\n")),
      false,
    );
    assert.equal(
      isAgentBrief([
        "Current behavior: nothing happens.",
        "Desired behavior: it should retry.",
        "Acceptance criteria: retries three times.",
      ].join("\n\n")),
      false,
    );
  });

  it("rejects plain prose with none of the sections", () => {
    assert.equal(isAgentBrief("Worth adding a retry with backoff."), false);
  });

  it("rejects prose that merely mentions all four phrases in passing, rather than opening sections with them", () => {
    assert.equal(
      isAgentBrief(
        "Retries are out of scope for now, and the current behavior and desired behavior are " +
          "both unclear without writing the acceptance criteria first.",
      ),
      false,
    );
  });

  it("accepts a bold-labelled brief, the shape the ticket's own body uses", () => {
    const body = [
      "**Current behavior:** the retry loop hammers the API on every failure.",
      "**Desired behavior:** it should back off between attempts.",
      "**Acceptance criteria:** a failed call waits before its next attempt.",
      "**Out of scope:** a configurable backoff strategy.",
    ].join("\n\n");
    assert.equal(isAgentBrief(body), true);
  });
});

describe("referencedIssueIn", () => {
  const PILOT_SLUG = repoSlug("nadav-alon/pilot");

  it("reads a bare #n on a Blocked on: line as an issue in the same repo", () => {
    assert.deepEqual(referencedIssueIn("There is no widget port yet.\n\nBlocked on: #9.", PILOT_SLUG), {
      repo: PILOT_SLUG,
      number: issueNumber(9),
    });
  });

  it("reads owner/repo#n on a Blocked on: line as an issue in the named repo", () => {
    assert.deepEqual(
      referencedIssueIn("Blocked on: nadav-alon/data-platform#9.", PILOT_SLUG),
      { repo: repoSlug("nadav-alon/data-platform"), number: issueNumber(9) },
    );
  });

  it("ignores a bare #n mentioned in prose, unlike one on a Blocked on: line", () => {
    assert.equal(
      referencedIssueIn("Unlike #12, this needs its own widget port first.", PILOT_SLUG),
      undefined,
    );
  });

  it("takes the Blocked on: line's own issue even when another is mentioned in prose first", () => {
    assert.deepEqual(
      referencedIssueIn("Unlike #12, this needs its own widget port.\n\nBlocked on: #9.", PILOT_SLUG),
      { repo: PILOT_SLUG, number: issueNumber(9) },
    );
  });

  it("accepts Blocked on without a colon, and matched case-insensitively", () => {
    assert.deepEqual(referencedIssueIn("blocked ON #9.", PILOT_SLUG), {
      repo: PILOT_SLUG,
      number: issueNumber(9),
    });
  });

  it("answers undefined when the body names no issue", () => {
    assert.equal(
      referencedIssueIn("There is no widget port to build against yet.", PILOT_SLUG),
      undefined,
    );
  });

  it("answers undefined rather than guessing the same repo, when the named repo is not shaped like one", () => {
    assert.equal(referencedIssueIn("Blocked on: foo_bar/baz#9.", PILOT_SLUG), undefined);
  });
});

describe("hasBlockingDiscovery and DiscoveryRouting.blocking", () => {
  it("is false when every discovery is advisory", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const routing = await routeDiscoveries(tracker, ticket, ticket, [
      discovery({ kind: "suggestion" }),
    ]);

    assert.equal(hasBlockingDiscovery(routing), false);
    assert.deepEqual(routing.blocking, []);
  });

  it("is true for a correction or a prerequisite, filed or refused makes no difference", async (t) => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const correction = discovery({ kind: "correction" });
    const routing = await routeDiscoveries(tracker, ticket, ticket, [correction]);
    assert.equal(hasBlockingDiscovery(routing), true);
    assert.deepEqual(routing.blocking, [correction]);

    t.mock.method(tracker, "comment", async () => {
      throw new Error("the tracker refused the comment");
    });
    const refusedRouting = await routeDiscoveries(tracker, ticket, ticket, [correction]);
    assert.equal(hasBlockingDiscovery(refusedRouting), true);
    assert.deepEqual(refusedRouting.blocking, [correction]);
  });

  it("keeps the agent's own order across a mix of advisory and blocking kinds", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const clarification = discovery({ kind: "clarification", title: "First" });
    const correction = discovery({ kind: "correction", title: "Second" });
    const prerequisite = discovery({ kind: "prerequisite", title: "Third" });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [
      clarification,
      correction,
      prerequisite,
    ]);

    assert.deepEqual(routing.blocking, [correction, prerequisite]);
  });

  it("excludes a prerequisite that named an existing, still-open issue and blocked it directly", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const blocker = tracker.addEligibleTicket(PILOT, {
      number: issueNumber(9),
      title: "The widget port",
    });
    const prerequisite = discovery({
      kind: "prerequisite",
      body: `Blocked on: #${blocker.number}.`,
    });

    const routing = await routeDiscoveries(tracker, ticket, ticket, [prerequisite]);

    assert.equal(hasBlockingDiscovery(routing), false);
    assert.deepEqual(routing.blocking, []);
  });
});

describe("routeRunDiscoveries", () => {
  it("answers undefined when the run filed nothing and dropped nothing", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());

    assert.equal(await routeRunDiscoveries(tracker, ticket, undefined), undefined);
    assert.equal(await routeRunDiscoveries(tracker, ticket, []), undefined);
    assert.equal(await routeRunDiscoveries(tracker, ticket, [], 0), undefined);
  });

  it("routes an implementation run's discoveries against its own ticket, naming no crossTarget", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());

    const routed = await routeRunDiscoveries(tracker, ticket, [discovery()]);

    assert.equal(routed?.target.number, ticket.number);
    assert.equal(routed?.crossTarget, undefined);
    assert.equal(routed?.routing.filed.length, 1);
  });

  it("routes a review run's discoveries against the implementation ticket it belongs to, naming it as crossTarget", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const review = await tracker.createReviewTicket(
      ticket,
      pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
    );

    const routed = await routeRunDiscoveries(tracker, review, [
      discovery({ kind: "prerequisite" }),
    ]);

    assert.equal(routed?.target.number, ticket.number);
    assert.equal(routed?.crossTarget?.number, ticket.number);
    assert.equal(tracker.discoveredTickets[0]?.discoveredWhile.number, ticket.number);
  });

  it("carries a positive discoveriesDropped through onto the routing even when nothing was filed", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());

    const routed = await routeRunDiscoveries(tracker, ticket, [], 2);

    assert.equal(routed?.routing.discoveriesDropped, 2);
    assert.equal(routed?.routing.filed.length, 0);
  });

  it("never resolves a target for a pull request ticket that only dropped files, since nothing would be routed against it", async (t) => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const review = await tracker.createReviewTicket(
      ticket,
      pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
    );
    const listOpenIssues = t.mock.method(tracker, "listOpenIssues");

    const routed = await routeRunDiscoveries(tracker, review, [], 2);

    assert.equal(routed?.target.number, review.number);
    assert.equal(routed?.crossTarget, undefined);
    assert.equal(routed?.routing.discoveriesDropped, 2);
    assert.equal(listOpenIssues.mock.callCount(), 0);
  });

  it("carries discoveriesDropped through alongside filed discoveries", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());

    const routed = await routeRunDiscoveries(tracker, ticket, [discovery()], 3);

    assert.equal(routed?.routing.discoveriesDropped, 3);
    assert.equal(routed?.routing.filed.length, 1);
  });

  it("refuses every discovery when a pull request ticket's implementation ticket cannot be found", async () => {
    const tracker = new FakeIssueTracker();
    // A review ticket built by hand, with no `parent` recorded — the shape a
    // truncated backlog would leave `listOpenIssues` reporting.
    const review = tracker.addEligibleTicket(PILOT, {
      number: issueNumber(8),
      title: "Review #7",
      pullRequest: {
        kind: "review",
        url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
      },
    });

    const routed = await routeRunDiscoveries(tracker, review, [discovery()]);

    assert.equal(routed?.routing.filed.length, 0);
    assert.equal(routed?.routing.refused.length, 1);
    assert.match(routed?.routing.refused[0]?.reason ?? "", /could not find the implementation ticket/);
  });

  it("routes a spec review run's discoveries against the supertask it belongs to, naming it as crossTarget", async () => {
    const tracker = new FakeIssueTracker();
    const supertask = tracker.addSupertask(PILOT, {
      number: issueNumber(66),
      title: "Too big for one run",
    });
    const specReview = await tracker.createSpecReviewTicket(supertask, "Review it.");

    const routed = await routeRunDiscoveries(tracker, specReview, [
      discovery({ kind: "prerequisite" }),
    ]);

    assert.equal(routed?.target.number, supertask.number);
    assert.equal(routed?.crossTarget?.number, supertask.number);
    assert.equal(tracker.discoveredTickets[0]?.discoveredWhile.number, supertask.number);
  });

  it("refuses every discovery when a spec review ticket's supertask cannot be found", async () => {
    const tracker = new FakeIssueTracker();
    // A spec review ticket built by hand, with no `parent` recorded — the
    // shape a truncated backlog would leave `listOpenIssues` reporting. Read
    // back through `listOpenIssues`, the way selection does, so it carries
    // `specReview: true` — `addSpecReviewTicket` hands back the raw stored
    // ticket, before that is folded in from its label.
    tracker.addSpecReviewTicket(PILOT, {
      number: issueNumber(52),
      title: "Review the loop spec",
    });
    const { issues } = await tracker.listOpenIssues(PILOT);
    const specReview = issues.find((issue) => issue.ticket.number === issueNumber(52))?.ticket;
    assert.ok(specReview !== undefined);

    const routed = await routeRunDiscoveries(tracker, specReview, [discovery()]);

    assert.equal(routed?.routing.filed.length, 0);
    assert.equal(routed?.routing.refused.length, 1);
    assert.match(routed?.routing.refused[0]?.reason ?? "", /could not find the supertask/);
  });
});

describe("routeRunDiscoveries sub-issue parent", () => {
  it("makes a spec review run's prerequisite and suggestion sub-issues of the supertask, the prerequisite still blocking it", async () => {
    const tracker = new FakeIssueTracker();
    const supertask = tracker.addSupertask(PILOT, {
      number: issueNumber(66),
      title: "Too big for one run",
    });
    const specReview = await tracker.createSpecReviewTicket(supertask, "Review it.");

    await routeRunDiscoveries(tracker, specReview, [
      discovery({ kind: "prerequisite", title: "Needs X" }),
      discovery({ kind: "suggestion", title: "Could do Y" }),
    ]);

    const open = await tracker.listOpenIssues(PILOT);
    const [prerequisite, suggestion] = tracker.discoveredTickets;
    assert.equal(prerequisite?.blocking, true);
    assert.equal(suggestion?.blocking, false);
    for (const opened of [prerequisite, suggestion]) {
      assert.equal(
        open.issues.find((issue) => issue.ticket.number === opened?.ticket.number)?.parent,
        supertask.number,
      );
    }
  });

  it("gives an implementation run's discovery no parent", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());

    await routeRunDiscoveries(tracker, ticket, [discovery({ kind: "suggestion" })]);

    const open = await tracker.listOpenIssues(PILOT);
    const opened = tracker.discoveredTickets[0]?.ticket;
    assert.equal(
      open.issues.find((issue) => issue.ticket.number === opened?.number)?.parent,
      undefined,
    );
  });

  it("gives a review run's discovery no parent", async () => {
    const tracker = new FakeIssueTracker();
    const ticket = tracker.addEligibleTicket(PILOT, implementation());
    const review = await tracker.createReviewTicket(
      ticket,
      pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
    );

    await routeRunDiscoveries(tracker, review, [discovery({ kind: "suggestion" })]);

    const open = await tracker.listOpenIssues(PILOT);
    const opened = tracker.discoveredTickets[0]?.ticket;
    assert.ok(opened !== undefined);
    assert.equal(
      open.issues.find((issue) => issue.ticket.number === opened.number)?.parent,
      undefined,
    );
  });
});
