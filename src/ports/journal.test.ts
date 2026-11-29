import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { InvocationOutcome, InvocationRecord } from "./journal.ts";
import { JOURNAL_LIMIT, QUIET_JOURNAL_LIMIT, trimJournal } from "./journal.ts";
import { processId } from "./process-id.ts";

let tick = 0;
function record(outcome?: InvocationOutcome): InvocationRecord {
  const openedAt = new Date(Date.UTC(2026, 0, 1) + tick++ * 60_000);
  return outcome === undefined
    ? { openedAt, process: processId(1) }
    : {
        openedAt,
        process: processId(1),
        closedAt: new Date(openedAt.getTime() + 1000),
        outcome,
        projects: [],
        freed: [],
      };
}

describe("trimJournal", () => {
  it("keeps the last records that worked past a flood of dry-queue ones", () => {
    const worked = Array.from({ length: JOURNAL_LIMIT }, () =>
      record("work-selected"),
    );
    const flood = Array.from({ length: QUIET_JOURNAL_LIMIT * 3 }, () =>
      record("dry-queue"),
    );
    const trimmed = trimJournal([...worked, ...flood]);

    assert.deepEqual(trimmed.slice(0, JOURNAL_LIMIT), worked);
    assert.deepEqual(trimmed.slice(JOURNAL_LIMIT), flood.slice(-QUIET_JOURNAL_LIMIT));
  });

  it("limits stood-down records with the dry-queue ones", () => {
    const quiet = Array.from({ length: QUIET_JOURNAL_LIMIT + 5 }, (_, i) =>
      record(i % 2 === 0 ? "dry-queue" : "stood-down"),
    );
    assert.deepEqual(trimJournal(quiet), quiet.slice(5));
  });

  it("never trims an in-flight record ahead of a closed one that did something", () => {
    const inFlight = [record(), record()];
    const failed = Array.from({ length: JOURNAL_LIMIT - 1 }, () =>
      record("invocation-failed"),
    );
    assert.deepEqual(trimJournal([...inFlight, ...failed]), [
      ...inFlight,
      ...failed.slice(1),
    ]);
  });

  it("keeps every quiet record up to their limit when an in-flight record ages", () => {
    const inFlight = [record(), record()];
    const failed = Array.from({ length: JOURNAL_LIMIT }, () =>
      record("invocation-failed"),
    );
    const quiet = Array.from({ length: 3 }, () => record("dry-queue"));
    assert.deepEqual(trimJournal([...inFlight, ...failed, ...quiet]), [
      ...inFlight,
      ...failed.slice(2),
      ...quiet,
    ]);
  });

  it("keeps records in their original order", () => {
    const a = record("dry-queue");
    const b = record("work-selected");
    const c = record();
    assert.deepEqual(trimJournal([a, b, c]), [a, b, c]);
  });
});
