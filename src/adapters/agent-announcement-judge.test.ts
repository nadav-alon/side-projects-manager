import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { issueNumber, repoSlug, type Ticket } from "../ports/index.ts";
import { announcementFromReply, announcementJudgeOver, announcementJudgePrompt } from "./agent-announcement-judge.ts";

const TICKET: Ticket = { repo: repoSlug("nadav-alon/pilot"), number: issueNumber(7), title: "Faster search" };

describe("announcementJudgePrompt", () => {
  it("offers the way out of an announcement on an ordinary ticket, with the pull request", () => {
    const prompt = announcementJudgePrompt({ ticket: TICKET, body: "Make it fast", pullRequestBody: "Closes #7" });

    assert.match(prompt, /Faster search/);
    assert.match(prompt, /Make it fast/);
    assert.match(prompt, /Closes #7/);
    assert.match(prompt, /NONE/);
  });

  it("forbids asking for tools or access, and has a supertask fall back on its own text", () => {
    const prompt = announcementJudgePrompt({ ticket: { ...TICKET, supertask: true }, body: "" });

    assert.match(prompt, /no tools and no access/);
    assert.match(prompt, /own title and body/);
  });

  it("never offers the way out on a supertask", () => {
    const prompt = announcementJudgePrompt({ ticket: { ...TICKET, supertask: true }, body: "" });

    assert.doesNotMatch(prompt, /NONE/);
    assert.match(prompt, /always gets an announcement/);
  });
});

describe("announcementFromReply", () => {
  it("reads the one word NONE as no announcement", () => {
    assert.equal(announcementFromReply(" NONE\n"), undefined);
  });

  it("reads one or two lines as the announcement, trimmed", () => {
    assert.equal(announcementFromReply("\nSearch is faster.\n"), "Search is faster.");
  });

  it("refuses a reply of more than two lines", () => {
    assert.throws(() => announcementFromReply("a\nb\nc"), /not one or two lines/);
  });
});

describe("announcementJudgeOver", () => {
  it("asks once more when the first reply is prose, and answers the second", async () => {
    const replies = ["Can't write this yet.\nI need repo access.\nApprove gh?", "Search is faster."];
    const prompts: string[] = [];
    const judge = announcementJudgeOver(async (prompt) => {
      prompts.push(prompt);
      return replies[prompts.length - 1] ?? "";
    });

    assert.equal(await judge.judge({ ticket: { ...TICKET, supertask: true }, body: "" }), "Search is faster.");
    assert.equal(prompts.length, 2);
  });

  it("fails, posting nothing, when the second reply is prose too", async () => {
    const judge = announcementJudgeOver(async () => "a\nb\nc");

    await assert.rejects(judge.judge({ ticket: TICKET, body: "" }), /not one or two lines/);
  });
});
