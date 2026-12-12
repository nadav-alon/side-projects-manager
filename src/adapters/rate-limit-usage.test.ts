import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { epochMilliseconds } from "../ports/epoch-milliseconds.ts";
import { epochSeconds } from "../ports/epoch-seconds.ts";
import { usedPercentage } from "../ports/used-percentage.ts";
import { usageFromStreamLine } from "./rate-limit-usage.ts";

const CAPTURED = readFileSync(new URL("./fixtures/rate-limit-event.jsonl", import.meta.url), "utf8").trim();

describe("usage from a stream line", () => {
  it("reads each window's percentage, reset and observation time from a captured event", () => {
    const observedAt = epochMilliseconds(Date.parse("2026-12-12T13:58:03.520Z"));
    assert.deepEqual(usageFromStreamLine(CAPTURED), {
      fiveHour: { usedPercentage: usedPercentage(37), resetsAt: epochSeconds(1797084000), observedAt },
      weekly: { usedPercentage: usedPercentage(37), resetsAt: epochSeconds(1797120000), observedAt },
    });
  });

  it("reads nothing from other lines, or an event without windows", () => {
    assert.deepEqual(usageFromStreamLine('{"type":"result","note":"rate_limit_event"}'), {});
    assert.deepEqual(usageFromStreamLine("not json rate_limit_event"), {});
    assert.deepEqual(
      usageFromStreamLine('{"type":"rate_limit_event","rate_limit_info":{},"written_at":"2026-12-12T13:58:03.520Z"}'),
      {},
    );
  });
});
