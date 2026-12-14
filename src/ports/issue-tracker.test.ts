import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { releaseTag } from "./release-tag.ts";
import { issueNumber } from "./issue-number.ts";
import { login } from "./login.ts";
import {
  bumpTicketTitle,
  isBumpTicketFor,
  MODEL_LABEL_PREFIX,
  READY_DISCOVERY_LABEL,
  READY_FOR_AGENT_LABEL,
  SIZE_LABEL_PREFIX,
  SPEC_REVIEW_LABEL,
  UX_REVIEW_LABEL,
  DESIGN_REVIEW_LABEL,
  SUPERTASK_LABEL,
  LIVE_WRITE_LABEL,
  TURBOABLE_LABEL,
  carriesReadyDiscoveryLabel,
  parseTicketReference,
  carriesReadyForAgent,
  carriesSpecReviewLabel,
  carriesUxReviewLabel,
  carriesDesignReviewLabel,
  ENHANCEMENT_LABEL,
  isAnnounceable,
  isDesignReviewTicket,
  carriesSupertaskLabel,
  declaredSize,
  grantConsentAt,
  isApplyReviewTicket,
  isPullRequestTicket,
  isRebaseTicket,
  isReviewTicket,
  isSpecReviewTicket,
  isUxReviewTicket,
  isSupertask,
  labelWasPresentAt,
  modelLabelOf,
  sizeLabelOf,
  ticketKind,
  ticketPrioritiesIn,
  turboableConsentAt,
  type LabelAction,
  type LabelTimelineEvent,
  type OpenIssue,
} from "./issue-tracker.ts";
import { modelName } from "./model-name.ts";
import { pullRequestUrl } from "./pull-request-url.ts";
import { repoSlug } from "./repo-slug.ts";
import type { RunSpan, WorkedTicket } from "./store.ts";
import { ticketPriority } from "./ticket-priority.ts";

const PILOT = repoSlug("nadav-alon/pilot");

function openIssue(
  number: number,
  facts: { priority?: 1 | 2 | 3; parent?: number; blockers?: number[] } = {},
): OpenIssue {
  return {
    ticket: {
      repo: PILOT,
      number: issueNumber(number),
      title: `Issue ${number}`,
      ...(facts.priority === undefined
        ? {}
        : { priority: ticketPriority(facts.priority) }),
    },
    eligible: true,
    author: login("nadav-alon"),
    labels: [],
    openBlockers: (facts.blockers ?? []).map((number) => ({ repo: PILOT, number: issueNumber(number) })),
    openBlockerNumbers: (facts.blockers ?? []).map(issueNumber),
    ...(facts.parent === undefined
      ? {}
      : { parent: issueNumber(facts.parent) }),
  };
}

/** Each issue's ticket priority as a plain object, for readable assertions. */
function prioritiesOf(...issues: OpenIssue[]): Record<number, number> {
  return Object.fromEntries(
    ticketPrioritiesIn({ issues, truncated: false }),
  );
}

describe("ticketPrioritiesIn", () => {
  it("carries a spec's priority label into its sub-issues and theirs", () => {
    assert.deepEqual(
      prioritiesOf(
        openIssue(1, { priority: 1 }),
        openIssue(2, { parent: 1 }),
        openIssue(3, { parent: 2 }),
      ),
      { 1: 1, 2: 1, 3: 1 },
    );
  });

  it("carries a ticket's priority label into its blockers and theirs", () => {
    assert.deepEqual(
      prioritiesOf(
        openIssue(1, { priority: 1, blockers: [2] }),
        openIssue(2, { blockers: [3] }),
        openIssue(3),
      ),
      { 1: 1, 2: 1, 3: 1 },
    );
  });

  it("carries a priority label along sub-issue and blocker steps in any mix", () => {
    assert.deepEqual(
      prioritiesOf(
        openIssue(4, { parent: 3 }),
        openIssue(3),
        openIssue(2, { parent: 1, blockers: [3] }),
        openIssue(1, { priority: 1 }),
      ),
      { 1: 1, 2: 1, 3: 1, 4: 1 },
    );
  });

  it("gives an issue the smallest of its own label and every label reaching it", () => {
    assert.deepEqual(
      prioritiesOf(
        openIssue(2, { priority: 3, parent: 1 }),
        openIssue(1, { priority: 1 }),
      ),
      { 1: 1, 2: 1 },
    );
    assert.deepEqual(
      prioritiesOf(
        openIssue(1, { priority: 3 }),
        openIssue(2, { priority: 1, parent: 1 }),
      ),
      { 1: 3, 2: 1 },
    );
  });

  it("lends nothing from a sub-issue to its parent or siblings", () => {
    assert.deepEqual(
      prioritiesOf(
        openIssue(1),
        openIssue(2, { priority: 1, parent: 1 }),
        openIssue(3, { parent: 1 }),
      ),
      { 2: 1 },
    );
  });

  it("lends nothing from a blocker to what it blocks", () => {
    assert.deepEqual(
      prioritiesOf(
        openIssue(1, { priority: 3, blockers: [2] }),
        openIssue(2, { priority: 1 }),
      ),
      { 1: 3, 2: 1 },
    );
  });

  it("takes nothing from a parent or blocker number it did not read", () => {
    assert.deepEqual(
      prioritiesOf(
        openIssue(1, { parent: 99, blockers: [98] }),
        openIssue(2, { priority: 2, blockers: [97] }),
      ),
      { 2: 2 },
    );
  });

  it("gives every issue in a blocked-by cycle the smallest label in it", () => {
    assert.deepEqual(
      prioritiesOf(
        openIssue(1, { priority: 3, blockers: [2] }),
        openIssue(2, { blockers: [3] }),
        openIssue(3, { priority: 2, blockers: [1] }),
      ),
      { 1: 2, 2: 2, 3: 2 },
    );
  });
});

describe("carriesReadyForAgent", () => {
  it("finds ready-for-agent among other labels, whatever its case", () => {
    assert.equal(carriesReadyForAgent(["bug", READY_FOR_AGENT_LABEL]), true);
    assert.equal(carriesReadyForAgent(["Ready-For-Agent"]), true);
  });

  it("finds nothing in labels without it", () => {
    assert.equal(carriesReadyForAgent(["ready-for-human", "ready"]), false);
    assert.equal(carriesReadyForAgent([]), false);
  });
});

describe("carriesSupertaskLabel", () => {
  it("finds the supertask label among other labels, whatever its case", () => {
    assert.equal(carriesSupertaskLabel(["bug", SUPERTASK_LABEL]), true);
    assert.equal(carriesSupertaskLabel(["Supertask"]), true);
  });

  it("finds nothing in labels without it", () => {
    assert.equal(carriesSupertaskLabel(["ready-for-agent", "super"]), false);
    assert.equal(carriesSupertaskLabel([]), false);
  });
});

describe("isSupertask", () => {
  it("reads true only when the ticket carries the supertask fact", () => {
    assert.equal(
      isSupertask({ repo: PILOT, number: issueNumber(1), title: "x", supertask: true }),
      true,
    );
    assert.equal(
      isSupertask({ repo: PILOT, number: issueNumber(2), title: "y" }),
      false,
    );
  });
});

describe("carriesSpecReviewLabel", () => {
  it("finds the spec review label among other labels, whatever its case", () => {
    assert.equal(carriesSpecReviewLabel(["bug", SPEC_REVIEW_LABEL]), true);
    assert.equal(carriesSpecReviewLabel(["Spec-Review"]), true);
  });

  it("finds nothing in labels without it", () => {
    assert.equal(carriesSpecReviewLabel(["ready-for-agent", "review"]), false);
    assert.equal(carriesSpecReviewLabel([]), false);
  });
});

describe("carriesReadyDiscoveryLabel", () => {
  it("finds the ready discovery label among other labels, whatever its case", () => {
    assert.equal(carriesReadyDiscoveryLabel(["bug", READY_DISCOVERY_LABEL]), true);
    assert.equal(carriesReadyDiscoveryLabel(["Ready-Discovery"]), true);
  });

  it("finds nothing in labels without it", () => {
    assert.equal(carriesReadyDiscoveryLabel(["ready-for-agent", "size:S"]), false);
    assert.equal(carriesReadyDiscoveryLabel([]), false);
  });
});

const PULL_REQUEST = pullRequestUrl(
  "https://github.com/nadav-alon/pilot/pull/12",
);

describe("ticketKind", () => {
  it("reads a ticket bound to a review as a review", () => {
    const ticket = {
      repo: PILOT,
      number: issueNumber(13),
      title: "Review #12",
      pullRequest: { kind: "review" as const, url: PULL_REQUEST },
    };

    assert.equal(ticketKind(ticket), "review");
  });

  it("reads a ticket bound to an apply-review as an apply-review", () => {
    const ticket = {
      repo: PILOT,
      number: issueNumber(13),
      title: "Apply the review",
      pullRequest: { kind: "apply-review" as const, url: PULL_REQUEST },
    };

    assert.equal(ticketKind(ticket), "apply-review");
  });

  it("reads a ticket bound to a rebase as a rebase", () => {
    const ticket = {
      repo: PILOT,
      number: issueNumber(13),
      title: "Rebase #12",
      pullRequest: { kind: "rebase" as const, url: PULL_REQUEST },
    };

    assert.equal(ticketKind(ticket), "rebase");
  });

  it("reads a ticket naming no pull request as an implementation", () => {
    assert.equal(
      ticketKind({ repo: PILOT, number: issueNumber(12), title: "Add a thing" }),
      "implementation",
    );
  });

  it("reads a ticket naming no pull request but carrying the spec review label as a spec review", () => {
    assert.equal(
      ticketKind({
        repo: PILOT,
        number: issueNumber(16),
        title: "Review the loop spec",
        specReview: true,
      }),
      "spec-review",
    );
  });

  it("reads a ticket naming no pull request but carrying the ux-review label as a ux review", () => {
    assert.equal(
      ticketKind({
        repo: PILOT,
        number: issueNumber(17),
        title: "Review how it feels",
        uxReview: true,
      }),
      "ux-review",
    );
  });

  it("prefers the pull request binding's kind over the ux-review label", () => {
    const ticket = {
      repo: PILOT,
      number: issueNumber(13),
      title: "Review #12",
      pullRequest: { kind: "review" as const, url: PULL_REQUEST },
      uxReview: true as const,
    };

    assert.equal(ticketKind(ticket), "review");
  });

  it("prefers the spec review label over the ux-review label", () => {
    assert.equal(
      ticketKind({
        repo: PILOT,
        number: issueNumber(18),
        title: "Review both",
        specReview: true,
        uxReview: true,
      }),
      "spec-review",
    );
  });

  it("prefers the pull request binding's kind over the spec review label", () => {
    const ticket = {
      repo: PILOT,
      number: issueNumber(13),
      title: "Review #12",
      pullRequest: { kind: "review" as const, url: PULL_REQUEST },
      specReview: true as const,
    };

    assert.equal(ticketKind(ticket), "review");
  });
});

describe("design review tickets", () => {
  const base = { repo: PILOT, number: issueNumber(19), title: "Review the design" };

  it("reads a ticket naming no pull request but carrying the design-review label as a design review", () => {
    assert.equal(ticketKind({ ...base, designReview: true }), "design-review");
  });

  it("prefers every other kind over the design-review label", () => {
    assert.equal(ticketKind({ ...base, designReview: true, uxReview: true }), "ux-review");
    assert.equal(ticketKind({ ...base, designReview: true, specReview: true }), "spec-review");
    assert.equal(
      ticketKind({
        ...base,
        designReview: true,
        pullRequest: { kind: "review", url: PULL_REQUEST },
      }),
      "review",
    );
  });

  it("is a design review only with the fact and none of the kinds that outrank it", () => {
    assert.equal(isDesignReviewTicket({ ...base, designReview: true }), true);
    assert.equal(isDesignReviewTicket(base), false);
    assert.equal(isDesignReviewTicket({ ...base, designReview: true, uxReview: true }), false);
    assert.equal(isDesignReviewTicket({ ...base, designReview: true, specReview: true }), false);
  });

  it("finds the label among others, whatever its case", () => {
    assert.equal(carriesDesignReviewLabel(["bug", DESIGN_REVIEW_LABEL]), true);
    assert.equal(carriesDesignReviewLabel(["Design-Review"]), true);
    assert.equal(carriesDesignReviewLabel(["ux-review"]), false);
  });
});

describe("carriesUxReviewLabel", () => {
  it("finds the ux-review label among other labels, whatever its case", () => {
    assert.equal(carriesUxReviewLabel(["bug", UX_REVIEW_LABEL]), true);
    assert.equal(carriesUxReviewLabel(["UX-Review"]), true);
  });

  it("reads false without it", () => {
    assert.equal(carriesUxReviewLabel(["ready-for-agent", "spec-review"]), false);
  });
});

describe("isUxReviewTicket", () => {
  it("reads true only for a ticket with no pull request, no spec review fact and the ux review fact", () => {
    const base = { repo: PILOT, number: issueNumber(16), title: "Review how it feels" };
    assert.equal(isUxReviewTicket({ ...base, uxReview: true }), true);
    assert.equal(isUxReviewTicket(base), false);
    assert.equal(
      isUxReviewTicket({ ...base, uxReview: true, specReview: true }),
      false,
    );
    assert.equal(
      isUxReviewTicket({
        ...base,
        uxReview: true,
        pullRequest: { kind: "review", url: PULL_REQUEST },
      }),
      false,
    );
  });
});

describe("isSpecReviewTicket", () => {
  it("reads true only for a ticket with no pull request and the spec review fact", () => {
    assert.equal(
      isSpecReviewTicket({
        repo: PILOT,
        number: issueNumber(16),
        title: "Review the loop spec",
        specReview: true,
      }),
      true,
    );
    assert.equal(
      isSpecReviewTicket({ repo: PILOT, number: issueNumber(12), title: "Add a thing" }),
      false,
    );
    assert.equal(
      isSpecReviewTicket({
        repo: PILOT,
        number: issueNumber(13),
        title: "Review #12",
        pullRequest: { kind: "review", url: PULL_REQUEST },
      }),
      false,
    );
  });
});

describe("isReviewTicket, isApplyReviewTicket, isRebaseTicket and isPullRequestTicket", () => {
  const review = {
    repo: PILOT,
    number: issueNumber(13),
    title: "Review #12",
    pullRequest: { kind: "review" as const, url: PULL_REQUEST },
  };
  const applyReview = {
    repo: PILOT,
    number: issueNumber(14),
    title: "Apply the review",
    pullRequest: { kind: "apply-review" as const, url: PULL_REQUEST },
  };
  const rebase = {
    repo: PILOT,
    number: issueNumber(15),
    title: "Rebase #12",
    pullRequest: { kind: "rebase" as const, url: PULL_REQUEST },
  };
  const implementation = { repo: PILOT, number: issueNumber(12), title: "Add a thing" };

  it("tells a review ticket from the other three kinds", () => {
    assert.equal(isReviewTicket(review), true);
    assert.equal(isReviewTicket(applyReview), false);
    assert.equal(isReviewTicket(rebase), false);
    assert.equal(isReviewTicket(implementation), false);
  });

  it("tells an apply-review ticket from the other three kinds", () => {
    assert.equal(isApplyReviewTicket(applyReview), true);
    assert.equal(isApplyReviewTicket(review), false);
    assert.equal(isApplyReviewTicket(rebase), false);
    assert.equal(isApplyReviewTicket(implementation), false);
  });

  it("tells a rebase ticket from the other three kinds", () => {
    assert.equal(isRebaseTicket(rebase), true);
    assert.equal(isRebaseTicket(review), false);
    assert.equal(isRebaseTicket(applyReview), false);
    assert.equal(isRebaseTicket(implementation), false);
  });

  it("tells a pull-request-bound ticket, of any of the three kinds, from an implementation", () => {
    assert.equal(isPullRequestTicket(review), true);
    assert.equal(isPullRequestTicket(applyReview), true);
    assert.equal(isPullRequestTicket(rebase), true);
    assert.equal(isPullRequestTicket(implementation), false);
  });

  it("reads an implementation ticket's own declared size", () => {
    const sized = { ...implementation, sizeLabel: { kind: "declared" as const, size: "L" as const } };

    assert.equal(declaredSize(sized), "L");
  });

  it("names no size for an implementation ticket that declares none", () => {
    assert.equal(declaredSize(implementation), undefined);
  });

  it("names no size for a pull request ticket, whatever it declares", () => {
    const sized = { ...review, sizeLabel: { kind: "declared" as const, size: "L" as const } };

    assert.equal(declaredSize(sized), undefined);
  });
});

describe("modelLabelOf", () => {
  it("names no model for a ticket without a model label", () => {
    assert.equal(modelLabelOf([READY_FOR_AGENT_LABEL, "enhancement"]), undefined);
    assert.equal(modelLabelOf([]), undefined);
  });

  it("names the model a single model label names", () => {
    assert.deepEqual(modelLabelOf([READY_FOR_AGENT_LABEL, "model:opus"]), {
      kind: "named",
      name: modelName("opus"),
    });
  });

  it("passes the name through as written, whatever it is", () => {
    assert.deepEqual(modelLabelOf(["model:Not-A-Claude-Model"]), {
      kind: "named",
      name: modelName("Not-A-Claude-Model"),
    });
  });

  it("marks two model labels as conflicting, carrying every name", () => {
    assert.deepEqual(modelLabelOf(["model:opus", "bug", "model:haiku"]), {
      kind: "conflicting",
      names: [modelName("opus"), modelName("haiku")],
      labels: ["model:opus", "model:haiku"],
    });
  });

  it("keeps conflicting labels as written, whatever the prefix's case", () => {
    assert.deepEqual(modelLabelOf(["Model:Opus", "model:haiku"]), {
      kind: "conflicting",
      names: [modelName("Opus"), modelName("haiku")],
      labels: ["Model:Opus", "model:haiku"],
    });
  });

  it("reads only labels that start with the prefix, whatever its case", () => {
    assert.equal(MODEL_LABEL_PREFIX, "model:");
    assert.equal(modelLabelOf(["my-model:opus", "models:opus"]), undefined);
    assert.deepEqual(modelLabelOf(["MODEL:Opus"]), {
      kind: "named",
      name: modelName("Opus"),
    });
  });

  it("marks a bare prefix unusable, since it is a model label naming no model", () => {
    assert.deepEqual(modelLabelOf(["model:"]), {
      kind: "unusable",
      labels: ["model:"],
    });
  });

  it("marks a name no run could be handed unusable, carrying the labels as written", () => {
    assert.deepEqual(
      modelLabelOf(["model: opus", "bug", "model:claude opus", "model:-p"]),
      {
        kind: "unusable",
        labels: ["model: opus", "model:claude opus", "model:-p"],
      },
    );
  });

  it("marks a ticket unusable even beside a usable model label", () => {
    assert.deepEqual(modelLabelOf(["model:opus", "model:"]), {
      kind: "unusable",
      labels: ["model:"],
    });
  });
});

describe("sizeLabelOf", () => {
  it("declares no size for a ticket without a size label", () => {
    assert.equal(sizeLabelOf([READY_FOR_AGENT_LABEL, "enhancement"]), undefined);
    assert.equal(sizeLabelOf([]), undefined);
  });

  for (const letter of ["S", "M", "L", "XL"] as const) {
    it(`declares ${letter} for a ticket labelled size:${letter}`, () => {
      assert.deepEqual(sizeLabelOf([READY_FOR_AGENT_LABEL, `size:${letter}`]), {
        kind: "declared",
        size: letter,
      });
    });
  }

  it("counts the larger of two declared sizes, whichever order they're labelled in", () => {
    assert.deepEqual(sizeLabelOf(["size:S", "size:L"]), {
      kind: "declared",
      size: "L",
    });
    assert.deepEqual(sizeLabelOf(["size:XL", "size:M"]), {
      kind: "declared",
      size: "XL",
    });
  });

  it("reads only labels that start with the prefix, whatever its case", () => {
    assert.equal(SIZE_LABEL_PREFIX, "size:");
    assert.equal(sizeLabelOf(["my-size:S", "sizes:S"]), undefined);
    assert.deepEqual(sizeLabelOf(["SIZE:m"]), {
      kind: "declared",
      size: "M",
    });
  });

  it("marks a size label naming no recognised size unusable, carrying it as written", () => {
    assert.deepEqual(sizeLabelOf(["size:huge"]), {
      kind: "unusable",
      labels: ["size:huge"],
    });
  });

  it("marks a ticket unusable even beside a recognised size", () => {
    assert.deepEqual(sizeLabelOf(["size:S", "size:huge"]), {
      kind: "unusable",
      labels: ["size:huge"],
    });
  });
});

describe("labelWasPresentAt", () => {
  const DAY_1 = new Date("2026-01-01T00:00:00Z");
  const DAY_2 = new Date("2026-01-02T00:00:00Z");
  const DAY_3 = new Date("2026-01-03T00:00:00Z");

  function event(
    action: LabelAction,
    at: Date,
    label: string = TURBOABLE_LABEL,
  ): LabelTimelineEvent {
    return { label, action, at };
  }

  it("answers false where the label was never applied", () => {
    assert.equal(labelWasPresentAt([], TURBOABLE_LABEL, DAY_2), false);
  });

  it("answers true once labelled, at and after the instant it was", () => {
    const events = [event("labeled", DAY_1)];
    assert.equal(labelWasPresentAt(events, TURBOABLE_LABEL, DAY_1), true);
    assert.equal(labelWasPresentAt(events, TURBOABLE_LABEL, DAY_2), true);
  });

  it("answers false before a label added later", () => {
    assert.equal(
      labelWasPresentAt([event("labeled", DAY_2)], TURBOABLE_LABEL, DAY_1),
      false,
    );
  });

  it("answers false once added and then removed again before the instant", () => {
    const events = [event("labeled", DAY_1), event("unlabeled", DAY_2)];
    assert.equal(labelWasPresentAt(events, TURBOABLE_LABEL, DAY_3), false);
    // Still true at the instant it was added, before the removal.
    assert.equal(labelWasPresentAt(events, TURBOABLE_LABEL, DAY_1), true);
  });

  it("takes the latest event at or before the instant, whatever order events are given in", () => {
    const events = [
      event("unlabeled", DAY_3),
      event("labeled", DAY_1),
      event("labeled", DAY_2),
    ];
    assert.equal(labelWasPresentAt(events, TURBOABLE_LABEL, DAY_2), true);
    assert.equal(labelWasPresentAt(events, TURBOABLE_LABEL, DAY_3), false);
  });

  it("matches the label without regard to case", () => {
    assert.equal(
      labelWasPresentAt(
        [event("labeled", DAY_1, "Turboable")],
        TURBOABLE_LABEL,
        DAY_2,
      ),
      true,
    );
  });

  it("ignores events for other labels", () => {
    assert.equal(
      labelWasPresentAt(
        [event("labeled", DAY_1, "ready-for-agent")],
        TURBOABLE_LABEL,
        DAY_2,
      ),
      false,
    );
  });
});

describe("turboableConsentAt", () => {
  const DAY_1 = new Date("2026-01-01T00:00:00Z");
  const DAY_2 = new Date("2026-01-02T00:00:00Z");
  const DAY_3 = new Date("2026-01-03T00:00:00Z");
  const DAY_4 = new Date("2026-01-04T00:00:00Z");
  const OTHER_REPO = repoSlug("nadav-alon/other");

  const TICKET = { repo: PILOT, number: issueNumber(40), title: "Some ticket" };
  const OTHER_TICKET = { repo: PILOT, number: issueNumber(41), title: "Another ticket" };

  function event(
    action: LabelAction,
    at: Date,
    label: string = TURBOABLE_LABEL,
  ): LabelTimelineEvent {
    return { label, action, at };
  }

  function span(ticket: WorkedTicket, startedAt: Date, endedAt?: Date): RunSpan {
    return { repo: ticket.repo, number: ticket.number, startedAt, ...(endedAt && { endedAt }) };
  }

  it("reads as consent where the label predates the instant and no span covers the grant", () => {
    const events = [event("labeled", DAY_1)];
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_3, []), { consented: true });
  });

  it("reads as no consent, naming the run span, where a span in the same repo, closed, covers the grant", () => {
    const events = [event("labeled", DAY_2)];
    const spans = [span(OTHER_TICKET, DAY_1, DAY_3)];
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_4, spans), {
      consented: false,
      reason: "inside-run-span",
    });
  });

  it("reads as no consent, naming the run span, where a still-open span in the same repo covers the grant", () => {
    const events = [event("labeled", DAY_2)];
    const spans = [span(OTHER_TICKET, DAY_1)];
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_4, spans), {
      consented: false,
      reason: "inside-run-span",
    });
  });

  it("rejects a grant at exactly a span's startedAt or endedAt — inclusive bounds", () => {
    const spans = [span(OTHER_TICKET, DAY_2, DAY_3)];
    assert.deepEqual(
      turboableConsentAt(TICKET, [event("labeled", DAY_2)], DAY_4, spans),
      { consented: false, reason: "inside-run-span" },
    );
    assert.deepEqual(
      turboableConsentAt(TICKET, [event("labeled", DAY_3)], DAY_4, spans),
      { consented: false, reason: "inside-run-span" },
    );
  });

  it("reads as no consent, naming the run span, where a span in a different repo covers the grant", () => {
    const events = [event("labeled", DAY_2)];
    const spans = [span({ repo: OTHER_REPO, number: OTHER_TICKET.number }, DAY_1, DAY_3)];
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_4, spans), {
      consented: false,
      reason: "inside-run-span",
    });
  });

  it("reads as consent where a span in a different repo ended before the grant", () => {
    const events = [event("labeled", DAY_3)];
    const spans = [span({ repo: OTHER_REPO, number: OTHER_TICKET.number }, DAY_1, DAY_2)];
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_4, spans), { consented: true });
  });

  it("reads as consent where the label was removed and re-added outside every span", () => {
    const events = [
      event("labeled", DAY_1),
      event("unlabeled", DAY_2),
      event("labeled", DAY_4),
    ];
    const spans = [span(OTHER_TICKET, DAY_1, DAY_2)];
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_4, spans), { consented: true });
  });

  describe("with grant records", () => {
    const MINUTE = 60 * 1000;
    const labeledAt = new Date("2026-01-02T12:00:00Z");
    const inside = [span(OTHER_TICKET, DAY_1, DAY_3)];
    const grantAt = (ticket: WorkedTicket, at: Date) => [
      { repo: ticket.repo, number: ticket.number, grantedAt: at },
    ];

    it("counts a grant inside a run span when a record for the ticket matches the labeled event", () => {
      const events = [event("labeled", labeledAt)];
      assert.deepEqual(
        turboableConsentAt(TICKET, events, DAY_4, inside, grantAt(TICKET, labeledAt)),
        { consented: true },
      );
    });

    it("counts a grant inside a run span of a different repo when a record matches, and declines it without one", () => {
      const events = [event("labeled", labeledAt)];
      const elsewhere = [span({ repo: OTHER_REPO, number: OTHER_TICKET.number }, DAY_1, DAY_3)];
      assert.deepEqual(
        turboableConsentAt(TICKET, events, DAY_4, elsewhere, grantAt(TICKET, labeledAt)),
        { consented: true },
      );
      assert.deepEqual(turboableConsentAt(TICKET, events, DAY_4, elsewhere, []), {
        consented: false,
        reason: "inside-run-span",
      });
    });

    it("declines the same grant without a record", () => {
      assert.deepEqual(
        turboableConsentAt(TICKET, [event("labeled", labeledAt)], DAY_4, inside, []),
        { consented: false, reason: "inside-run-span" },
      );
    });

    it("matches a record exactly 2 minutes from the event, either side, and no further", () => {
      const events = [event("labeled", labeledAt)];
      for (const offset of [-2 * MINUTE, 2 * MINUTE]) {
        const near = grantAt(TICKET, new Date(labeledAt.getTime() + offset));
        assert.deepEqual(turboableConsentAt(TICKET, events, DAY_4, inside, near), { consented: true });
      }
      for (const offset of [-2 * MINUTE - 1, 2 * MINUTE + 1]) {
        const far = grantAt(TICKET, new Date(labeledAt.getTime() + offset));
        assert.deepEqual(turboableConsentAt(TICKET, events, DAY_4, inside, far), {
          consented: false,
          reason: "inside-run-span",
        });
      }
    });

    it("does not cover a label removed and re-added later than the record's window", () => {
      const readded = new Date(labeledAt.getTime() + 10 * MINUTE);
      const events = [
        event("labeled", labeledAt),
        event("unlabeled", new Date(labeledAt.getTime() + MINUTE)),
        event("labeled", readded),
      ];
      assert.deepEqual(
        turboableConsentAt(TICKET, events, DAY_4, inside, grantAt(TICKET, labeledAt)),
        { consented: false, reason: "inside-run-span" },
      );
    });

    it("ignores a record for another ticket", () => {
      assert.deepEqual(
        turboableConsentAt(TICKET, [event("labeled", labeledAt)], DAY_4, inside, grantAt(OTHER_TICKET, labeledAt)),
        { consented: false, reason: "inside-run-span" },
      );
    });

    it("lets a record rescue nothing but the run-span check", () => {
      assert.deepEqual(turboableConsentAt(TICKET, [], DAY_4, inside, grantAt(TICKET, labeledAt)), {
        consented: false,
        reason: "never-labeled",
      });
    });
  });

  it("rejects a ticket's own span covering its own grant", () => {
    const events = [event("labeled", DAY_1)];
    const spans = [span(TICKET, DAY_1, DAY_3)];
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_2, spans), {
      consented: false,
      reason: "inside-run-span",
    });
  });

  it("behaves identically to labelWasPresentAt when no spans are recorded", () => {
    const events = [event("labeled", DAY_1), event("unlabeled", DAY_2)];
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_1, []), { consented: true });
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_3, []), {
      consented: false,
      reason: "not-labeled-in-time",
    });
  });

  it("reads as no consent, naming that it was never labelled, where turboable was never granted, whatever the spans", () => {
    assert.deepEqual(turboableConsentAt(TICKET, [], DAY_2, []), {
      consented: false,
      reason: "never-labeled",
    });
  });

  it("reads as no consent, naming the timeline rather than never-labeled, where turboable was labelled but not by the instant", () => {
    const events = [event("labeled", DAY_3)];
    assert.deepEqual(turboableConsentAt(TICKET, events, DAY_2, []), {
      consented: false,
      reason: "not-labeled-in-time",
    });
  });
});

describe("grantConsentAt for live-write", () => {
  const DAY_1 = new Date("2026-01-01T00:00:00Z");
  const DAY_2 = new Date("2026-01-02T00:00:00Z");
  const DAY_3 = new Date("2026-01-03T00:00:00Z");
  const DAY_4 = new Date("2026-01-04T00:00:00Z");
  const TICKET = { repo: PILOT, number: issueNumber(40), title: "Some ticket" };
  const OTHER = { repo: PILOT, number: issueNumber(41) };
  const labeled = (label: string, at: Date): LabelTimelineEvent => ({ label, action: "labeled", at });
  const span: RunSpan = { repo: PILOT, number: OTHER.number, startedAt: DAY_1, endedAt: DAY_3 };

  it("reads consent from the live-write label, never from turboable's", () => {
    assert.deepEqual(grantConsentAt("live-write", TICKET, [labeled(LIVE_WRITE_LABEL, DAY_1)], DAY_2, []), {
      consented: true,
    });
    assert.deepEqual(grantConsentAt("live-write", TICKET, [labeled(TURBOABLE_LABEL, DAY_1)], DAY_2, []), {
      consented: false,
      reason: "never-labeled",
    });
  });

  it("applies the same timing: a label added after the instant is too late", () => {
    assert.deepEqual(grantConsentAt("live-write", TICKET, [labeled(LIVE_WRITE_LABEL, DAY_3)], DAY_2, []), {
      consented: false,
      reason: "not-labeled-in-time",
    });
  });

  it("rejects a grant inside a run span unless a live-write record vouches for it", () => {
    const events = [labeled(LIVE_WRITE_LABEL, DAY_2)];
    const turboableRecord = [{ repo: PILOT, number: TICKET.number, grantedAt: DAY_2 }];
    const liveWriteRecord = [{ ...turboableRecord[0]!, label: "live-write" as const }];
    const inside = { consented: false, reason: "inside-run-span" };
    assert.deepEqual(grantConsentAt("live-write", TICKET, events, DAY_4, [span]), inside);
    assert.deepEqual(grantConsentAt("live-write", TICKET, events, DAY_4, [span], turboableRecord), inside);
    assert.deepEqual(grantConsentAt("live-write", TICKET, events, DAY_4, [span], liveWriteRecord), {
      consented: true,
    });
  });

  it("rejects a grant inside a run span of a different repo unless a live-write record vouches for it", () => {
    const events = [labeled(LIVE_WRITE_LABEL, DAY_2)];
    const elsewhere: RunSpan = { ...span, repo: repoSlug("nadav-alon/other") };
    const liveWriteRecord = [{ repo: PILOT, number: TICKET.number, grantedAt: DAY_2, label: "live-write" as const }];
    assert.deepEqual(grantConsentAt("live-write", TICKET, events, DAY_4, [elsewhere]), {
      consented: false,
      reason: "inside-run-span",
    });
    assert.deepEqual(grantConsentAt("live-write", TICKET, events, DAY_4, [elsewhere], liveWriteRecord), {
      consented: true,
    });
  });
});

describe("parseTicketReference", () => {
  it("reads owner/repo#n", () => {
    assert.deepEqual(parseTicketReference("nadav-alon/pilot#7"), { repo: PILOT, number: issueNumber(7) });
  });

  for (const text of ["pilot#7", "nadav-alon/pilot", "nadav-alon/pilot#0", "nadav-alon/pilot#7x", "#7", ""]) {
    it(`refuses ${JSON.stringify(text)}`, () => {
      assert.throws(() => parseTicketReference(text), /Not a ticket reference/);
    });
  }
});

describe("bump ticket titles", () => {
  it("names the package and the release it asks for", () => {
    assert.equal(bumpTicketTitle("household-ui", releaseTag("v0.5.1")), "Bump household-ui to v0.5.1");
  });

  it("recognises a bump ticket for the package whatever release it asks for", () => {
    assert.equal(isBumpTicketFor({ title: "Bump household-ui to v0.2.0" }, "household-ui"), true);
  });

  it("does not take another package's bump ticket, or any other ticket, for it", () => {
    assert.equal(isBumpTicketFor({ title: "Bump data-platform to v0.2.0" }, "household-ui"), false);
    assert.equal(isBumpTicketFor({ title: "Bump household-ui to main" }, "household-ui"), false);
    assert.equal(isBumpTicketFor({ title: "Fix household-ui" }, "household-ui"), false);
  });
});

describe("isAnnounceable", () => {
  it("holds for an enhancement with no parent, whatever the label's case", () => {
    assert.equal(isAnnounceable([ENHANCEMENT_LABEL], false), true);
    assert.equal(isAnnounceable(["bug", "Enhancement"], false), true);
  });

  it("fails for an enhancement with a parent, and for a ticket that is no enhancement", () => {
    assert.equal(isAnnounceable([ENHANCEMENT_LABEL], true), false);
    assert.equal(isAnnounceable(["bug"], false), false);
  });
});
