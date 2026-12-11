import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { epochSeconds, isEpochSeconds } from "./epoch-seconds.ts";

describe("isEpochSeconds", () => {
  it("accepts the epoch itself and a present-day instant", () => {
    assert.equal(isEpochSeconds(0), true);
    assert.equal(isEpochSeconds(1_800_000_000), true);
  });

  it("rejects a negative or non-finite instant", () => {
    assert.equal(isEpochSeconds(-1), false);
    assert.equal(isEpochSeconds(Number.NaN), false);
    assert.equal(isEpochSeconds(Number.POSITIVE_INFINITY), false);
  });

  it("accepts a fractional instant", () => {
    assert.equal(isEpochSeconds(1.5), true);
  });
});

describe("epochSeconds", () => {
  it("throws naming the offending value", () => {
    assert.throws(() => epochSeconds(-5), { name: "TypeError", message: /-5/ });
  });
});
