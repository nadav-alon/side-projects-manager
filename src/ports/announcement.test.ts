import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { announcement, isAnnouncement } from "./announcement.ts";

describe("isAnnouncement", () => {
  it("accepts one line, or two", () => {
    assert.equal(isAnnouncement("The board now shows what landed."), true);
    assert.equal(isAnnouncement("The board now shows what landed.\nYou can see it under Landed."), true);
  });

  it("rejects an empty, padded, blank-lined or three-line text", () => {
    assert.equal(isAnnouncement(""), false);
    assert.equal(isAnnouncement(" padded "), false);
    assert.equal(isAnnouncement("one\n\ntwo"), false);
    assert.equal(isAnnouncement("one\ntwo\nthree"), false);
  });
});

describe("announcement", () => {
  it("narrows a valid text and throws on an invalid one", () => {
    assert.equal(announcement("A thing changed."), "A thing changed.");
    assert.throws(() => announcement(""), TypeError);
  });
});
