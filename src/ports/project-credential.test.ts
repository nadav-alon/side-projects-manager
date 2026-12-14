import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isProjectCredential, projectCredential } from "./project-credential.ts";

describe("projectCredential", () => {
  it("accepts an upper-case variable name", () => {
    assert.equal(projectCredential("GH_TOKEN_HOUSEHOLD"), "GH_TOKEN_HOUSEHOLD");
  });

  it("refuses a lower-case name, a value that is not a name, and each of the manager's own", () => {
    for (const value of ["gh_token_x", "1TOKEN", "A B", "", "ghp_secret=1", "GH_TOKEN", "GITHUB_TOKEN", "GH_REVIEW_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      assert.equal(isProjectCredential(value), false, JSON.stringify(value));
      assert.throws(() => projectCredential(value), TypeError);
    }
  });
});
