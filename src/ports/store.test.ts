import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { issueNumber } from "./issue-number.ts";
import type { InvocationRecord, Journal, OpenInvocation } from "./journal.ts";
import { processId } from "./process-id.ts";
import { repoSlug } from "./repo-slug.ts";
import type { RunSpan } from "./store.ts";
import { tokenCount } from "./token-count.ts";
import { RETENTION_MS, recordGrant, recordRun, recordRunSpanStarted, runSpanInProgress, withoutGrant } from "./store.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const TICKET_7 = { repo: PILOT, number: issueNumber(7) };

const OPENER: OpenInvocation = {
  openedAt: new Date("2026-01-01T08:09:00.000Z"),
  process: processId(7563),
};

const SPAN: RunSpan = {
  ...TICKET_7,
  startedAt: new Date("2026-01-01T09:00:00.000Z"),
};

function journalOf(records: InvocationRecord[]): Journal {
  return { records };
}

describe("recordRun", () => {
  it("drops runs finished more than the retention window before the new one", () => {
    const at = new Date("2026-01-01T09:00:00.000Z");
    const old = { at: new Date(at.getTime() - RETENTION_MS - 1), tokensUsed: tokenCount(1) };
    const edge = { at: new Date(at.getTime() - RETENTION_MS), tokensUsed: tokenCount(2) };
    const cost = { at, tokensUsed: tokenCount(3) };

    const state = recordRun({ runs: [old, edge] }, cost);

    assert.deepEqual(state.runs, [edge, cost]);
  });
});

describe("recordRunSpanStarted", () => {
  it("drops spans that ended, or began if open, beyond the retention window", () => {
    const at = SPAN.startedAt;
    const before = (ms: number) => new Date(at.getTime() - ms);
    const goneEnded = { ...SPAN, number: issueNumber(1), startedAt: before(RETENTION_MS + 9), endedAt: before(RETENTION_MS + 1) };
    const goneOpen = { ...SPAN, number: issueNumber(2), startedAt: before(RETENTION_MS + 1) };
    const keptEnded = { ...SPAN, number: issueNumber(3), startedAt: before(RETENTION_MS + 9), endedAt: before(RETENTION_MS) };

    const spans = recordRunSpanStarted([goneEnded, goneOpen, keptEnded], TICKET_7, at);

    assert.deepEqual(spans, [keptEnded, SPAN]);
  });

  it("stamps the span with the invocation that opened it, when given one", () => {
    const spans = recordRunSpanStarted(undefined, TICKET_7, SPAN.startedAt, OPENER);

    assert.deepEqual(spans, [{ ...SPAN, openedBy: OPENER }]);
  });

  it("leaves the opening invocation off the span when none is given", () => {
    const spans = recordRunSpanStarted(undefined, TICKET_7, SPAN.startedAt);

    assert.deepEqual(spans, [SPAN]);
  });
});

describe("runSpanInProgress", () => {
  it("reads a span with its own endedAt as not in progress, whatever the journal says", () => {
    const span: RunSpan = { ...SPAN, endedAt: SPAN.startedAt, openedBy: OPENER };

    assert.equal(runSpanInProgress(span, OPENER, journalOf([{ ...OPENER }])), false);
  });

  it("reads a span naming no opening invocation as still in progress", () => {
    assert.equal(runSpanInProgress(SPAN, OPENER, journalOf([])), true);
  });

  it("reads a span whose opening invocation is self and still open on the journal as in progress", () => {
    const span: RunSpan = { ...SPAN, openedBy: OPENER };

    assert.equal(runSpanInProgress(span, OPENER, journalOf([{ ...OPENER }])), true);
  });

  it("reads a span whose opening invocation is still open on the journal but is not self as not in progress", () => {
    const span: RunSpan = { ...SPAN, openedBy: OPENER };
    const self: OpenInvocation = { ...OPENER, process: processId(1) };

    assert.equal(runSpanInProgress(span, self, journalOf([{ ...OPENER }])), false);
  });

  it("reads a span whose opening invocation has closed as not in progress", () => {
    const span: RunSpan = { ...SPAN, openedBy: OPENER };
    const closed: InvocationRecord = { ...OPENER, closedAt: new Date("2026-01-01T09:30:00.000Z") };

    assert.equal(runSpanInProgress(span, OPENER, journalOf([closed])), false);
  });

  it("reads a span whose opening invocation is missing from the journal as not in progress", () => {
    const span: RunSpan = { ...SPAN, openedBy: OPENER };

    assert.equal(runSpanInProgress(span, OPENER, journalOf([])), false);
  });
});

describe("grant records by label", () => {
  const ticket = { repo: repoSlug("nadav-alon/pilot"), number: issueNumber(7) };
  const at = new Date("2026-01-01T00:00:00Z");

  it("keeps a live-write grant beside a turboable one, replacing only its own label", () => {
    const both = recordGrant(recordGrant(undefined, ticket, at), ticket, at, "live-write");
    assert.deepEqual(both, [
      { ...ticket, grantedAt: at },
      { ...ticket, grantedAt: at, label: "live-write" },
    ]);
    const later = new Date("2026-01-02T00:00:00Z");
    assert.deepEqual(recordGrant(both, ticket, later, "live-write"), [
      { ...ticket, grantedAt: at },
      { ...ticket, grantedAt: later, label: "live-write" },
    ]);
    assert.deepEqual(withoutGrant(both, ticket), [{ ...ticket, grantedAt: at, label: "live-write" }]);
  });
});
