import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { epochMilliseconds } from "../ports/epoch-milliseconds.ts";
import { epochSeconds } from "../ports/epoch-seconds.ts";
import { usedPercentage } from "../ports/used-percentage.ts";
import { tempHome } from "../testing/index.ts";
import { readUsageSnapshot, recordUsage, type UsageObservation } from "./usage-snapshot.ts";

const at = (observedAt: number, percentage = 10): UsageObservation => ({
  usedPercentage: usedPercentage(percentage),
  resetsAt: epochSeconds(1_800_000_000),
  observedAt: epochMilliseconds(observedAt),
});

describe("the usage snapshot", () => {
  it("holds both windows once recorded", async () => {
    const home = await tempHome("usage");
    recordUsage(home, { fiveHour: at(1), weekly: at(1, 40) });
    assert.deepEqual(readUsageSnapshot(home), { fiveHour: at(1), weekly: at(1, 40) });
  });

  it("keeps a stored window when an older observation arrives", async () => {
    const home = await tempHome("usage");
    recordUsage(home, { fiveHour: at(5, 50) });
    recordUsage(home, { fiveHour: at(2, 90) });
    assert.deepEqual(readUsageSnapshot(home), { fiveHour: at(5, 50) });
  });

  it("replaces a stored window with a newer observation", async () => {
    const home = await tempHome("usage");
    recordUsage(home, { fiveHour: at(2, 50) });
    recordUsage(home, { fiveHour: at(5, 60) });
    assert.deepEqual(readUsageSnapshot(home), { fiveHour: at(5, 60) });
  });

  it("keeps a stored window the input lacks, and writes nothing for empty input", async () => {
    const home = await tempHome("usage");
    recordUsage(home, { fiveHour: at(1), weekly: at(1) });
    recordUsage(home, { weekly: at(3, 70) });
    recordUsage(home, {});
    assert.deepEqual(readUsageSnapshot(home), { fiveHour: at(1), weekly: at(3, 70) });
  });
});

describe("a persisted snapshot out of range", () => {
  it("reads back as never observed", async () => {
    const home = await tempHome("usage");
    const valid = { usedPercentage: 10, resetsAt: 1_800_000_000, observedAt: 1 };
    await writeFile(
      path.join(home, "usage.json"),
      JSON.stringify({
        fiveHour: { ...valid, usedPercentage: 101 },
        weekly: { ...valid, resetsAt: -1 },
      }),
    );
    assert.deepEqual(readUsageSnapshot(home), {});
  });
});

describe("the usage snapshot's instants", () => {
  // The check is the two `@ts-expect-error` lines, which `npm run typecheck` enforces; the runtime
  // assertion only uses the constants.
  it("does not take epoch seconds for epoch milliseconds, or the reverse (checked by typecheck)", () => {
    const observation = at(1);
    // @ts-expect-error an instant in milliseconds is not one in seconds
    const resetsAt: typeof observation.resetsAt = observation.observedAt;
    // @ts-expect-error an instant in seconds is not one in milliseconds
    const observedAt: typeof observation.observedAt = observation.resetsAt;
    assert.equal(typeof resetsAt + typeof observedAt, "numbernumber");
  });
});
