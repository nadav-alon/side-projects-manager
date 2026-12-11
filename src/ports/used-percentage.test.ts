import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isUsedPercentage, usedPercentage } from "./used-percentage.ts";

describe("isUsedPercentage", () => {
  it("accepts the ends of the range and a fraction between", () => {
    assert.equal(isUsedPercentage(0), true);
    assert.equal(isUsedPercentage(23.5), true);
    assert.equal(isUsedPercentage(100), true);
  });

  it("rejects what falls outside 0 to 100 or is not finite", () => {
    assert.equal(isUsedPercentage(-1), false);
    assert.equal(isUsedPercentage(100.1), false);
    assert.equal(isUsedPercentage(Number.NaN), false);
    assert.equal(isUsedPercentage(Number.POSITIVE_INFINITY), false);
  });
});

describe("usedPercentage", () => {
  it("throws naming the offending value", () => {
    assert.throws(() => usedPercentage(101), { name: "TypeError", message: /101/ });
  });
});
