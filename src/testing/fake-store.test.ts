import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  exitCode,
  issueNumber,
  effortLevel,
  modelName,
  processId,
  repoSlug,
  tokenCount,
  transcriptDirectory,
  QUIET_JOURNAL_LIMIT,
  trimJournal,
} from "../ports/index.ts";
import { FakeStore } from "./fake-store.ts";

const PILOT = repoSlug("nadav-alon/pilot");

describe("FakeStore model defaults", () => {
  it("has no default for any kind until a test names one", async () => {
    assert.deepEqual(await new FakeStore().loadModelDefaults(), {});
  });

  it("reads back the model defaults a test gave it", async () => {
    const store = new FakeStore();
    store.modelDefaults = {
      review: { model: modelName("opus"), effort: effortLevel("high") },
    };

    assert.deepEqual(await store.loadModelDefaults(), {
      review: { model: modelName("opus"), effort: effortLevel("high") },
    });
  });
});

describe("FakeStore journal", () => {
  const OPENED_AT = new Date("2026-01-01T06:00:00.000Z");
  const CLOSED_AT = new Date("2026-01-01T06:10:00.000Z");
  const PROCESS = processId(4242);

  it("has no records until a test opens one", async () => {
    assert.deepEqual(await new FakeStore().loadJournal(), { records: [] });
  });

  it("appends an in-flight record when opened", async () => {
    const store = new FakeStore();

    await store.openInvocation({ openedAt: OPENED_AT, process: PROCESS });

    assert.deepEqual(await store.loadJournal(), {
      records: [{ openedAt: OPENED_AT, process: PROCESS }],
    });
  });

  it("closes an open record with what the invocation came to", async () => {
    const store = new FakeStore();
    const opened = await store.openInvocation({
      openedAt: OPENED_AT,
      process: PROCESS,
    });

    await store.closeInvocation(opened, {
      closedAt: CLOSED_AT,
      outcome: "work-selected",
      projects: [{ repo: PILOT, tokensUsed: tokenCount(1_000) }],
      freed: [],
    });

    assert.deepEqual(await store.loadJournal(), {
      records: [
        {
          openedAt: OPENED_AT,
          process: PROCESS,
          closedAt: CLOSED_AT,
          outcome: "work-selected",
          projects: [{ repo: PILOT, tokensUsed: tokenCount(1_000) }],
          freed: [],
        },
      ],
    });
  });

  it("names the freed entries on a record that is never closed", async () => {
    const store = new FakeStore();
    const opened = await store.openInvocation({
      openedAt: OPENED_AT,
      process: PROCESS,
    });

    await store.recordFreed(opened, [{ repo: PILOT, number: issueNumber(432) }]);

    assert.deepEqual(await store.loadJournal(), {
      records: [
        {
          openedAt: OPENED_AT,
          process: PROCESS,
          freed: [{ repo: PILOT, number: issueNumber(432) }],
        },
      ],
    });
  });

  it("refuses to record freed entries on a record that was never opened", async () => {
    const store = new FakeStore();

    await assert.rejects(
      store.recordFreed({ openedAt: OPENED_AT, process: PROCESS }, []),
      /no invocation record opened/,
    );
  });

  it("records an exit code when the invocation never reported", async () => {
    const store = new FakeStore();
    const opened = await store.openInvocation({
      openedAt: OPENED_AT,
      process: PROCESS,
    });

    await store.closeInvocation(opened, {
      closedAt: CLOSED_AT,
      outcome: "never-reported",
      projects: [],
      freed: [],
      exitCode: exitCode(7),
    });

    const [record] = (await store.loadJournal()).records;
    assert.equal(record?.outcome, "never-reported");
    assert.equal(record?.exitCode, 7);
  });

  it("rejects closing a record that was never opened", async () => {
    const store = new FakeStore();

    await assert.rejects(
      store.closeInvocation(
        { openedAt: OPENED_AT, process: PROCESS },
        { closedAt: CLOSED_AT, outcome: "dry-queue", projects: [], freed: [] },
      ),
      /no invocation record opened/,
    );
  });

  it("rejects closing a record that is already closed", async () => {
    const store = new FakeStore();
    const opened = await store.openInvocation({
      openedAt: OPENED_AT,
      process: PROCESS,
    });
    await store.closeInvocation(opened, {
      closedAt: CLOSED_AT,
      outcome: "dry-queue",
      projects: [],
      freed: [],
    });

    await assert.rejects(
      store.closeInvocation(opened, {
        closedAt: CLOSED_AT,
        outcome: "dry-queue",
        projects: [],
        freed: [],
      }),
      /already closed/,
    );
  });

  it("clears a run left on the record when the invocation closes, rather than leaving it stale", async () => {
    const store = new FakeStore();
    const opened = await store.openInvocation({
      openedAt: OPENED_AT,
      process: PROCESS,
    });
    await store.recordRunStarted(opened, {
      kind: "review",
      repo: PILOT,
      number: issueNumber(7),
      startedAt: OPENED_AT,
      transcriptDirectory: transcriptDirectory("/home/dev/transcripts/review-abc"),
    });

    await store.closeInvocation(opened, {
      closedAt: CLOSED_AT,
      outcome: "invocation-failed",
      projects: [],
      freed: [],
    });

    assert.equal((await store.loadJournal()).records[0]?.runs, undefined);
  });

  it("replaces a run's progress, and ignores progress for a run no longer going", async () => {
    const store = new FakeStore();
    const opened = await store.openInvocation({ openedAt: OPENED_AT, process: PROCESS });
    await store.recordRunStarted(opened, {
      kind: "review",
      repo: PILOT,
      number: issueNumber(7),
      startedAt: OPENED_AT,
      transcriptDirectory: transcriptDirectory("/home/dev/transcripts/review-abc"),
    });
    const progress = { toolCalls: 2, lastEventAt: OPENED_AT };

    await store.recordRunProgress(opened, PILOT, issueNumber(7), progress);
    assert.deepEqual((await store.loadJournal()).records[0]?.runs?.[0]?.progress, progress);

    await store.recordRunEnded(opened, PILOT, issueNumber(7));
    await store.recordRunProgress(opened, PILOT, issueNumber(7), progress);
    assert.equal((await store.loadJournal()).records[0]?.runs?.length, 0);
  });

  it("adds and clears a run in progress on the open record", async () => {
    const store = new FakeStore();
    const opened = await store.openInvocation({
      openedAt: OPENED_AT,
      process: PROCESS,
    });
    const run = {
      kind: "review" as const,
      repo: PILOT,
      number: issueNumber(7),
      startedAt: OPENED_AT,
      transcriptDirectory: transcriptDirectory("/home/dev/transcripts/review-abc"),
    };

    await store.recordRunStarted(opened, run);
    assert.deepEqual((await store.loadJournal()).records[0]?.runs, [run]);

    await store.recordRunEnded(opened, PILOT, issueNumber(7));
    assert.deepEqual((await store.loadJournal()).records[0]?.runs, []);
  });

  it("rejects starting a run against an invocation that was never opened", async () => {
    const store = new FakeStore();

    await assert.rejects(
      store.recordRunStarted(
        { openedAt: OPENED_AT, process: PROCESS },
        {
          kind: "review",
          repo: PILOT,
          number: issueNumber(7),
          startedAt: OPENED_AT,
          transcriptDirectory: transcriptDirectory("/home/dev/transcripts/review-abc"),
        },
      ),
      /no invocation record opened/,
    );
  });

  it("keeps only the most recent 50 records, oldest dropped first", async () => {
    const store = new FakeStore();
    for (let i = 0; i < 55; i += 1) {
      await store.openInvocation({
        openedAt: new Date(OPENED_AT.getTime() + i * 1_000),
        process: PROCESS,
      });
    }

    const journal = await store.loadJournal();

    assert.equal(journal.records.length, 50);
    assert.deepEqual(
      journal.records[0]?.openedAt,
      new Date(OPENED_AT.getTime() + 5_000),
    );
  });
});

describe("FakeStore journal trimming", () => {
  it("trims as trimJournal does: dry-queue records do not push out records that worked", async () => {
    const store = new FakeStore();
    const process = processId(1);
    const run = async (n: number, outcome: "dry-queue" | "work-selected") => {
      const opened = await store.openInvocation({
        openedAt: new Date(Date.UTC(2026, 0, 1) + n * 60_000),
        process,
      });
      await store.closeInvocation(opened, {
        closedAt: new Date(opened.openedAt.getTime() + 1000),
        outcome,
        projects: [],
        freed: [],
      });
    };
    await run(0, "work-selected");
    for (let n = 1; n <= QUIET_JOURNAL_LIMIT * 2; n++) await run(n, "dry-queue");

    const { records } = await store.loadJournal();
    assert.deepEqual(records, trimJournal(records));
    assert.equal(records[0]?.outcome, "work-selected");
    assert.equal(records.length, 1 + QUIET_JOURNAL_LIMIT);
  });
});
