import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Checkout } from "../ports/checkout.ts";
import { authenticatedGit, MissingGitCredential } from "./authenticated-git.ts";
import { milliseconds } from "../ports/milliseconds.ts";
import type { GitHubTokenEnv, hostGit } from "./hardened-git.ts";

const clone = "/tmp/clone" as Checkout;
const NO_USERNAME =
  "Command failed: git ls-remote origin\nfatal: could not read Username for 'https://github.com': No such device or address";

describe("authenticatedGit", () => {
  it("names the missing credential once a helper that gives none has been tried every time", async () => {
    let calls = 0;
    const git: typeof hostGit = async () => {
      calls += 1;
      throw new Error(NO_USERNAME);
    };

    await assert.rejects(
      authenticatedGit(clone, ["ls-remote", "origin"], { git, retryDelay: milliseconds(0) }),
      (error: unknown) =>
        error instanceof MissingGitCredential &&
        /GH_TOKEN/.test(error.message) &&
        /none confirmed/.test(error.message) &&
        /no credential/.test(error.message),
    );
    assert.equal(calls, 3);
  });

  it("answers when a later attempt gets its credential", async () => {
    let calls = 0;
    const git: typeof hostGit = async () => {
      calls += 1;
      if (calls === 1) throw new Error(NO_USERNAME);
      return { stdout: "abc\n", stderr: "" };
    };

    const { stdout } = await authenticatedGit(clone, ["ls-remote", "origin"], { git, retryDelay: milliseconds(0) });

    assert.equal(stdout, "abc\n");
  });

  it("passes any other failure through untried again", async () => {
    let calls = 0;
    const git: typeof hostGit = async () => {
      calls += 1;
      throw new Error("fatal: repository not found");
    };

    await assert.rejects(authenticatedGit(clone, ["fetch"], { git, retryDelay: milliseconds(0) }), /not found/);
    assert.equal(calls, 1);
  });

  it("hands the helper the token it is given", async () => {
    let seen: Readonly<GitHubTokenEnv> | undefined;
    const git: typeof hostGit = async (_clone, _args, options) => {
      seen = options?.env;
      return { stdout: "", stderr: "" };
    };

    await authenticatedGit(clone, ["fetch"], { git, env: { GH_TOKEN: "t" } });

    assert.deepEqual(seen, { GH_TOKEN: "t" });
  });
});
