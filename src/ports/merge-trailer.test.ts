import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { grantRecordTrailer, isMergeTrailer, mergeTrailer } from "./merge-trailer.ts";
import { issueNumber } from "./issue-number.ts";
import { repoSlug } from "./repo-slug.ts";

describe("a merge trailer", () => {
  it("is built from the ticket a grant record vouched for", () => {
    assert.equal(
      grantRecordTrailer({ repo: repoSlug("nadav-alon/pilot"), number: issueNumber(7) }),
      "Grant-Record: nadav-alon/pilot#7",
    );
  });

  it("accepts only the Grant-Record line", () => {
    assert.equal(isMergeTrailer("Grant-Record: nadav-alon/pilot#7"), true);
    for (const text of ["", "any text", "Grant-Record: pilot#7", "Grant-Record: o/r#0", "Grant-Record: o/r#7\nx", "grant-record: o/r#7"]) {
      assert.equal(isMergeTrailer(text), false, text);
      assert.throws(() => mergeTrailer(text), /Not a merge trailer/);
    }
  });
});
