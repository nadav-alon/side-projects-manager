import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { effortLevel, isEffortLevel } from "./effort-level.ts";

describe("isEffortLevel", () => {
  it("accepts each level the CLI's --effort takes", () => {
    for (const level of ["low", "medium", "high", "xhigh", "max"]) {
      assert.equal(isEffortLevel(level), true);
    }
  });

  it("rejects anything else, including an option-shaped value", () => {
    assert.equal(isEffortLevel(""), false);
    assert.equal(isEffortLevel("HIGH"), false);
    assert.equal(isEffortLevel("--model"), false);
  });
});

describe("effortLevel", () => {
  it("throws naming the offending value", () => {
    assert.throws(() => effortLevel("extreme"), /"extreme"/);
  });

  it("returns a valid level unchanged", () => {
    assert.equal(effortLevel("high"), "high");
  });
});
