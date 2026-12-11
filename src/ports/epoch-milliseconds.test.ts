import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { epochMilliseconds, isEpochMilliseconds } from "./epoch-milliseconds.ts";

describe("isEpochMilliseconds", () => {
  it("accepts the epoch itself and a present-day instant", () => {
    assert.equal(isEpochMilliseconds(0), true);
    assert.equal(isEpochMilliseconds(1_800_000_000), true);
  });

  it("rejects a negative or non-finite instant", () => {
    assert.equal(isEpochMilliseconds(-1), false);
    assert.equal(isEpochMilliseconds(Number.NaN), false);
    assert.equal(isEpochMilliseconds(Number.POSITIVE_INFINITY), false);
  });
});

describe("epochMilliseconds", () => {
  it("throws naming the offending value", () => {
    assert.throws(() => epochMilliseconds(-5), { name: "TypeError", message: /-5/ });
  });
});

describe("isEpochMilliseconds, whole numbers", () => {
  it("rejects a fractional instant", () => {
    assert.equal(isEpochMilliseconds(1.5), false);
  });
});
