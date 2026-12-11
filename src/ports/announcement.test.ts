import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { announcement, announcementComment, announcementIn, isAnnouncement, latestAnnouncementIn } from "./announcement.ts";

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

describe("announcementIn", () => {
  it("reads back the text an announcement comment carries", () => {
    const text = announcement("The board now shows what landed.");
    assert.equal(announcementIn(announcementComment(text)), text);
  });

  it("reads none from a comment that does not open with the marker, or has no text after it", () => {
    assert.equal(announcementIn("Thanks, looks good.\n📣 Announcement\nText"), undefined);
    assert.equal(announcementIn("📣 Announcement"), undefined);
    assert.equal(announcementIn("📣 Announcement\n  \n"), undefined);
  });
});

describe("latestAnnouncementIn", () => {
  it("is the last announcement among the comments, skipping any that carry none", () => {
    const comments = ["hello", announcementComment(announcement("First")), "thanks", announcementComment(announcement("Second")), "bye"];

    assert.equal(latestAnnouncementIn(comments), "Second");
  });

  it("is undefined where no comment carries one", () => {
    assert.equal(latestAnnouncementIn(["hello", "📣 Announcement"]), undefined);
    assert.equal(latestAnnouncementIn([]), undefined);
  });
});
