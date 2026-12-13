import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";

import { withCheckoutLock } from "./checkout-lock.ts";
import { githubRepoHost, pullRequestFrom } from "./github-repo-host.ts";
import {
  APPLIED_REVIEW_LABEL,
  APPLY_REVIEW_COMMENT,
  APPLY_REVIEW_MARKER,
  CLOSING_PULL_REQUEST_LIMIT,
  MergeabilityUnknown,
  NEEDS_REBASE_LABEL,
  ANNOUNCEMENT_MARKER,
  announcement,
  NIT_SECTION_HEADING,
  nits as toNits,
  OPEN_PULL_REQUEST_LIMIT,
  branch as toBranch,
  checkout as toCheckout,
  commitSha,
  issueNumber,
  pullRequestUrl,
  repoSlug,
  REVIEW_FINDING_FIELDS,
  REVIEWED_LABEL,
  ticketGist,
  TURBOABLE_LABEL,
  type Checkout,
  type Ticket,
  mergeTrailer,
} from "../ports/index.ts";
import { callWith, gate, HANGS, recordingGh, valueOf } from "../testing/index.ts";

const PILOT = repoSlug("nadav-alon/pilot");
const HEAD = commitSha("abcdef1234567");

/** `gh`'s GraphQL reply for a commit's rollup of `nodes`. */
const rollup = (nodes: unknown[], hasNextPage = false) => ({
  data: { repository: { object: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage }, nodes } } } } },
});

const run = promisify(execFile);

/**
 * A checkout with a bare repo behind it, so pushing is a real push. Only the
 * git half of the adapter is exercised here; everything that reaches GitHub
 * needs a credential and a network, and is left to the developer's own run.
 */
async function checkout(remote = "nadav-alon/pilot"): Promise<Checkout> {
  const root = await mkdtemp(path.join(tmpdir(), "repo-host-"));
  // Named as the remote it stands for, so the bare repo's path is what the
  // adapter compares the slug against.
  const origin = path.join(root, "origin", `${remote}.git`);
  const working = path.join(root, "location", "nadav-alon", "pilot");

  await mkdir(path.dirname(origin), { recursive: true });
  await run("git", ["init", "--bare", "--initial-branch=main", origin]);
  await run("git", ["clone", origin, working]);
  await run("git", ["-C", working, "config", "user.email", "test@example.com"]);
  await run("git", ["-C", working, "config", "user.name", "Test"]);
  return toCheckout(working);
}

/** Where `directory`'s `origin` remote lives. */
async function originOf(directory: string): Promise<string> {
  const { stdout } = await run("git", [
    "-C",
    directory,
    "remote",
    "get-url",
    "origin",
  ]);
  return stdout.trim();
}

/**
 * A commit landing on the remote from somewhere other than `directory` — a
 * pull request merged on GitHub, as far as the managed clone can tell. On
 * `branch`, which must already exist on the remote.
 */
async function landedElsewhere(
  directory: string,
  file: string,
  content = `${file}\n`,
  branch = "main",
): Promise<void> {
  const elsewhere = await mkdtemp(path.join(tmpdir(), "repo-host-elsewhere-"));
  await run("git", ["clone", await originOf(directory), elsewhere]);
  await run("git", ["-C", elsewhere, "config", "user.email", "test@example.com"]);
  await run("git", ["-C", elsewhere, "config", "user.name", "Test"]);
  await run("git", ["-C", elsewhere, "switch", branch]);
  await writeFile(path.join(elsewhere, file), content);
  await run("git", ["-C", elsewhere, "add", file]);
  await run("git", ["-C", elsewhere, "commit", "--message", `Update ${file}`]);
  await run("git", ["-C", elsewhere, "push", "origin", branch]);
}

/** The branch `origin/HEAD` names in `directory`, or undefined when unset. */
async function originHead(directory: string): Promise<string | undefined> {
  try {
    const { stdout } = await run("git", [
      "-C",
      directory,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
    ]);
    return stdout.trim();
  } catch {
    return undefined;
  }
}

/**
 * The remote's first commit, pushed from somewhere other than `directory`, so
 * that `directory` stays headless if it was cloned while the remote was empty.
 */
async function firstPushElsewhere(directory: string): Promise<void> {
  const elsewhere = await mkdtemp(path.join(tmpdir(), "repo-host-first-"));
  await run("git", ["clone", await originOf(directory), elsewhere]);
  await run("git", ["-C", elsewhere, "config", "user.email", "test@example.com"]);
  await run("git", ["-C", elsewhere, "config", "user.name", "Test"]);
  await writeFile(path.join(elsewhere, "first.md"), "first\n");
  await run("git", ["-C", elsewhere, "add", "first.md"]);
  await run("git", ["-C", elsewhere, "commit", "--message", "First"]);
  await run("git", ["-C", elsewhere, "push", "origin", "HEAD:main"]);
}

/**
 * A branch removed from the remote from somewhere other than `directory` — a
 * pull request merged on GitHub with its branch deleted, as far as the
 * managed clone can tell.
 */
async function deletedElsewhere(
  directory: string,
  branch: string,
): Promise<void> {
  await run("git", ["-C", await originOf(directory), "branch", "-D", branch]);
}

/** The managed location a `checkout()` sits in. */
function locationOf(directory: string): string {
  return path.resolve(directory, "..", "..");
}

/** What `revision` actually contains, as opposed to what is merely staged. */
async function filesIn(directory: string, revision: string): Promise<string[]> {
  const { stdout } = await run("git", [
    "-C",
    directory,
    "ls-tree",
    "-r",
    "--name-only",
    revision,
  ]);
  return stdout.split("\n").filter((line) => line !== "");
}

async function committedFiles(directory: string): Promise<string[]> {
  return filesIn(directory, "HEAD");
}

async function pushedFiles(
  directory: string,
  branch = "origin/main",
): Promise<string[]> {
  return filesIn(directory, branch);
}

/** The contents of `file` on a remote-tracking `revision`. */
async function pushedContent(
  directory: string,
  file: string,
  revision = "origin/harness",
): Promise<string> {
  const { stdout } = await run("git", [
    "-C",
    directory,
    "show",
    `${revision}:${file}`,
  ]);
  return stdout;
}

describe("parsing what gh pr create answered", () => {
  const OPENED = "https://github.com/nadav-alon/pilot/pull/1";

  it("accepts a pull request URL, trailing newline and all", () => {
    assert.deepEqual(pullRequestFrom(`${OPENED}\n`, ""), { url: OPENED });
  });

  it("says a pull request may exist, rather than that gh refused, when the answer is not one", () => {
    const result = pullRequestFrom("something went sideways", "");

    assert.match(
      "failure" in result ? result.failure : "",
      /something went sideways.*may have been opened/,
    );
  });

  it("names what the pull request would have been opened against, when given one", () => {
    const result = pullRequestFrom(
      "something went sideways",
      " against release-2",
    );

    assert.match(
      "failure" in result ? result.failure : "",
      /against release-2.*may have been opened/,
    );
  });
});

describe("creating a repo", () => {
  it("creates it private by default", async (t) => {
    const gh = await recordingGh(t, ":");

    await githubRepoHost().create(PILOT, "", "private");

    assert.deepEqual(callWith(await gh.calls(), "repo", "create"), [
      "repo",
      "create",
      PILOT,
      "--private",
    ]);
  });

  it("creates it public when asked", async (t) => {
    const gh = await recordingGh(t, ":");

    await githubRepoHost().create(PILOT, "", "public");

    assert.deepEqual(callWith(await gh.calls(), "repo", "create"), [
      "repo",
      "create",
      PILOT,
      "--public",
    ]);
  });

  it("passes the description along with the visibility", async (t) => {
    const gh = await recordingGh(t, ":");

    await githubRepoHost().create(PILOT, "A flight log", "public");

    assert.deepEqual(callWith(await gh.calls(), "repo", "create"), [
      "repo",
      "create",
      PILOT,
      "--public",
      "--description",
      "A flight log",
    ]);
  });
});

/**
 * Proposing against a bare repo on disk. The push is real; opening the pull
 * request is not, because `gh` cannot resolve a local path to a repository —
 * so every case here comes back as `pushed`, which is exactly the outcome the
 * git half is responsible for getting right.
 */
describe("proposing a scaffold to a project that predates the manager", () => {
  const propose = (directory: Checkout, paths: string[]) =>
    githubRepoHost().commitAndPropose(
      directory,
      "Install the agent harness",
      "body",
      paths,
      toBranch("harness"),
    );

  /** A checkout with history behind it, which is what "predates" means. */
  async function existing(): Promise<Checkout> {
    const directory = await checkout();
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);
    return directory;
  }

  it("commits to its own branch, leaving the one they were on untouched", async () => {
    const directory = await existing();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");

    const proposal = await propose(directory, ["AGENTS.md"]);

    assert.equal(proposal.kind, "pushed");
    assert.deepEqual(await pushedFiles(directory, "origin/harness"), [
      "AGENTS.md",
      "seed.md",
    ]);
    assert.deepEqual(await pushedFiles(directory), ["seed.md"]);
  });

  it("puts the developer back on the branch it found them on", async () => {
    const directory = await existing();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");

    await propose(directory, ["AGENTS.md"]);

    const { stdout } = await run("git", [
      "-C",
      directory,
      "branch",
      "--show-current",
    ]);
    assert.equal(stdout.trim(), "main");
  });

  it("puts them back even when the repo had no commits to go back to", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");

    await propose(directory, ["AGENTS.md"]);

    const { stdout } = await run("git", [
      "-C",
      directory,
      "branch",
      "--show-current",
    ]);
    assert.equal(stdout.trim(), "main");
  });

  it("leaves work the developer already had in the checkout uncommitted", async () => {
    const directory = await existing();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");
    await writeFile(path.join(directory, "half-finished.ts"), "// mine\n");
    await run("git", ["-C", directory, "add", "half-finished.ts"]);

    await propose(directory, ["AGENTS.md"]);

    assert.deepEqual(await pushedFiles(directory, "origin/harness"), [
      "AGENTS.md",
      "seed.md",
    ]);
    assert.equal(
      await readFile(path.join(directory, "half-finished.ts"), "utf8"),
      "// mine\n",
    );
  });

  it("proposes nothing when the checkout already has the scaffold", async () => {
    const directory = await existing();

    const proposal = await propose(directory, ["seed.md"]);

    assert.deepEqual(proposal, { kind: "unchanged" });
  });

  it("names the branch it pushed when no pull request could be opened", async () => {
    const directory = await existing();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");

    const proposal = await propose(directory, ["AGENTS.md"]);

    assert.equal(proposal.kind === "pushed" && proposal.branch, "harness");
    assert.ok(proposal.kind === "pushed" && proposal.failure !== "");
  });

  it("reports pushed rather than refused, when gh answers with something that is not a pull request URL", async (t) => {
    await recordingGh(t, "echo 'something went sideways'");
    const directory = await existing();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");

    const proposal = await propose(directory, ["AGENTS.md"]);

    assert.equal(proposal.kind, "pushed");
    assert.deepEqual(await pushedFiles(directory, "origin/harness"), [
      "AGENTS.md",
      "seed.md",
    ]);
  });

  it("updates a still-open proposal on a second call rather than failing", async () => {
    const directory = await existing();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot v1\n");
    await propose(directory, ["AGENTS.md"]);

    await writeFile(path.join(directory, "AGENTS.md"), "# pilot v2\n");
    const proposal = await propose(directory, ["AGENTS.md"]);

    assert.equal(proposal.kind, "pushed");
    assert.deepEqual(await pushedFiles(directory, "origin/harness"), [
      "AGENTS.md",
      "seed.md",
    ]);
    assert.equal(
      await pushedContent(directory, "AGENTS.md"),
      "# pilot v2\n",
    );
    const { stdout: current } = await run("git", [
      "-C",
      directory,
      "branch",
      "--show-current",
    ]);
    assert.equal(current.trim(), "main");
  });

  it("updates a proposal whose remote branch moved since the clone last fetched it", async () => {
    const directory = await existing();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot v1\n");
    await propose(directory, ["AGENTS.md"]);

    await landedElsewhere(directory, "MOVED.md", "moved\n", "harness");

    await writeFile(path.join(directory, "AGENTS.md"), "# pilot v2\n");
    const proposal = await propose(directory, ["AGENTS.md"]);

    assert.equal(proposal.kind, "pushed");
    assert.equal(
      await pushedContent(directory, "AGENTS.md"),
      "# pilot v2\n",
    );
  });

  it("updates a proposal whose remote branch was deleted after the clone last fetched it", async () => {
    const directory = await existing();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot v1\n");
    await propose(directory, ["AGENTS.md"]);
    await deletedElsewhere(directory, "harness");

    await writeFile(path.join(directory, "AGENTS.md"), "# pilot v2\n");
    const proposal = await propose(directory, ["AGENTS.md"]);

    assert.equal(proposal.kind, "pushed");
    assert.equal(
      await pushedContent(directory, "AGENTS.md"),
      "# pilot v2\n",
    );
  });
});

describe("publishing a scaffold", () => {
  it("commits and pushes the paths it was given", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");

    await githubRepoHost().commitAndPush(directory, "Install", ["AGENTS.md"]);

    assert.deepEqual(await committedFiles(directory), ["AGENTS.md"]);
    assert.deepEqual(await pushedFiles(directory), ["AGENTS.md"]);
  });

  it("leaves work the developer already had in the checkout uncommitted", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");
    await writeFile(path.join(directory, "half-finished.ts"), "// mine\n");
    await run("git", ["-C", directory, "add", "half-finished.ts"]);

    await githubRepoHost().commitAndPush(directory, "Install", ["AGENTS.md"]);

    assert.deepEqual(await committedFiles(directory), ["AGENTS.md"]);
    const { stdout } = await run("git", [
      "-C",
      directory,
      "status",
      "--porcelain",
      "half-finished.ts",
    ]);
    assert.match(stdout, /half-finished\.ts/);
  });

  it("commits nothing when the scaffold is already what is there", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");
    await githubRepoHost().commitAndPush(directory, "Install", ["AGENTS.md"]);

    await githubRepoHost().commitAndPush(directory, "Install again", [
      "AGENTS.md",
    ]);

    const { stdout } = await run("git", [
      "-C",
      directory,
      "log",
      "--format=%s",
    ]);
    assert.deepEqual(stdout.trim().split("\n"), ["Install"]);
  });
});

describe("publishing to a checkout the developer already had", () => {
  it("pushes to the branch it is on without re-pointing its upstream", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);
    await run("git", ["-C", directory, "checkout", "-b", "feature/x"]);
    await run("git", ["-C", directory, "push", "--set-upstream", "origin", "feature/x"]);
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");

    await githubRepoHost().commitAndPush(directory, "Install", ["AGENTS.md"]);

    const { stdout } = await run("git", [
      "-C",
      directory,
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{upstream}",
    ]);
    assert.equal(stdout.trim(), "origin/feature/x");
    assert.deepEqual(await pushedFiles(directory, "origin/feature/x"), [
      "AGENTS.md",
      "seed.md",
    ]);
  });

  it("refuses a detached HEAD before committing anything to it", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);
    await run("git", ["-C", directory, "checkout", "--detach"]);
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");

    await assert.rejects(
      githubRepoHost().commitAndPush(directory, "Install", ["AGENTS.md"]),
      /not on a branch/,
    );
    assert.deepEqual(await committedFiles(directory), ["seed.md"]);
  });
});

describe("checking a checkout for uncommitted changes", () => {
  it("answers false when none of the named paths differ from HEAD", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");
    await githubRepoHost().commitAndPush(directory, "Install", ["AGENTS.md"]);

    assert.equal(
      await githubRepoHost().hasUncommittedChanges(directory, ["AGENTS.md"]),
      false,
    );
  });

  it("answers true for an unstaged edit to a named path", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");
    await githubRepoHost().commitAndPush(directory, "Install", ["AGENTS.md"]);
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot, edited\n");

    assert.equal(
      await githubRepoHost().hasUncommittedChanges(directory, ["AGENTS.md"]),
      true,
    );
  });

  it("answers true for a staged edit to a named path", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");
    await githubRepoHost().commitAndPush(directory, "Install", ["AGENTS.md"]);
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot, edited\n");
    await run("git", ["-C", directory, "add", "AGENTS.md"]);

    assert.equal(
      await githubRepoHost().hasUncommittedChanges(directory, ["AGENTS.md"]),
      true,
    );
  });

  it("answers true for a named path that is untracked", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");

    assert.equal(
      await githubRepoHost().hasUncommittedChanges(directory, ["AGENTS.md"]),
      true,
    );
  });

  it("answers true for a named path deleted from the working tree", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");
    await githubRepoHost().commitAndPush(directory, "Install", ["AGENTS.md"]);
    await unlink(path.join(directory, "AGENTS.md"));

    assert.equal(
      await githubRepoHost().hasUncommittedChanges(directory, ["AGENTS.md"]),
      true,
    );
  });

  it("answers true for a named path nested in a directory that isn't tracked yet", async () => {
    const directory = await checkout();
    await mkdir(path.join(directory, "docs", "agents"), { recursive: true });
    await writeFile(
      path.join(directory, "docs", "agents", "coding-standards.md"),
      "# Coding Standards\n",
    );

    assert.equal(
      await githubRepoHost().hasUncommittedChanges(directory, [
        "docs/agents/coding-standards.md",
      ]),
      true,
    );
  });

  it("ignores a dirty path the caller did not name", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "AGENTS.md"), "# pilot\n");
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", [
      "AGENTS.md",
      "seed.md",
    ]);
    await writeFile(path.join(directory, "half-finished.ts"), "// mine\n");

    assert.equal(
      await githubRepoHost().hasUncommittedChanges(directory, ["AGENTS.md"]),
      false,
    );
  });
});

describe("the remote's default branch", () => {
  it("is recorded as origin/HEAD once a scaffold is pushed to an empty remote", async () => {
    const directory = await checkout();
    assert.equal(await originHead(directory), undefined);
    await writeFile(path.join(directory, "seed.md"), "seed\n");

    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);

    assert.equal(await originHead(directory), "refs/remotes/origin/main");
  });

  it("is recorded on a reused checkout that was cloned while its remote was empty", async () => {
    const directory = await checkout();
    await firstPushElsewhere(directory);
    assert.equal(await originHead(directory), undefined);

    await githubRepoHost(locationOf(directory)).clone(PILOT);

    assert.equal(await originHead(directory), "refs/remotes/origin/main");
  });

  it("is left as it was on a reused checkout that already has one", async () => {
    const directory = await checkout();
    await firstPushElsewhere(directory);
    await run("git", ["-C", directory, "fetch", "origin"]);
    await run("git", [
      "-C",
      directory,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/elsewhere",
    ]);

    await githubRepoHost(locationOf(directory)).clone(PILOT);

    assert.equal(await originHead(directory), "refs/remotes/origin/elsewhere");
  });
});

describe("finding the checkout", () => {
  it("reuses a clone of this project already in the managed location", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "mine.txt"), "kept\n");

    const found = await githubRepoHost(locationOf(directory)).clone(PILOT);

    assert.equal(found, directory);
    assert.equal(await readFile(path.join(found, "mine.txt"), "utf8"), "kept\n");
  });

  /** A clone with history, tracking `origin/main`, as the loop's own clone is. */
  async function seeded(): Promise<Checkout> {
    const directory = await checkout();
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);
    return directory;
  }

  it("brings a reused clone up to what its remote has", async () => {
    const directory = await seeded();
    await landedElsewhere(directory, "merged.md");

    const found = await githubRepoHost(locationOf(directory)).clone(PILOT);

    assert.deepEqual(await committedFiles(found), ["merged.md", "seed.md"]);
  });

  it("carries the developer's uncommitted work across the catch-up", async () => {
    const directory = await seeded();
    await landedElsewhere(directory, "merged.md");
    await writeFile(path.join(directory, "seed.md"), "mine\n");

    const found = await githubRepoHost(locationOf(directory)).clone(PILOT);

    assert.deepEqual(await committedFiles(found), ["merged.md", "seed.md"]);
    assert.equal(await readFile(path.join(found, "seed.md"), "utf8"), "mine\n");
  });

  /**
   * The catch-up this runs before a caller ever gets to ask whether the
   * checkout is dirty: an uncommitted edit that conflicts with what landed
   * upstream on the very same file surfaces as this generic clone refusal,
   * not as whatever more specific refusal the caller had in mind for a dirty
   * checkout — `uniform-sync-sweep.ts`'s `DIRTY_CHECKOUT_ERROR` among them.
   * The edit itself is never touched either way.
   */
  it("refuses to catch up when an uncommitted edit conflicts with what landed upstream on the same file", async () => {
    const directory = await seeded();
    await landedElsewhere(directory, "seed.md", "landed\n");
    await writeFile(path.join(directory, "seed.md"), "mine\n");

    await assert.rejects(
      githubRepoHost(locationOf(directory)).clone(PILOT),
      new RegExp(`${directory}.*cannot be brought up to date`),
    );
    assert.equal(await readFile(path.join(directory, "seed.md"), "utf8"), "mine\n");
  });

  it("refuses a clone whose branch has moved apart from its remote", async () => {
    const directory = await seeded();
    await landedElsewhere(directory, "merged.md");
    await writeFile(path.join(directory, "local.md"), "local\n");
    await run("git", ["-C", directory, "add", "local.md"]);
    await run("git", ["-C", directory, "commit", "--message", "Local only"]);

    await assert.rejects(
      githubRepoHost(locationOf(directory)).clone(PILOT),
      new RegExp(`${directory}.*cannot be brought up to date`),
    );
    // Refused, not rewritten: the local commit is still where it was.
    assert.deepEqual(await committedFiles(directory), ["local.md", "seed.md"]);
  });

  /**
   * A whole clone of another project — fetch, fast-forward and all — has to
   * finish while this one waits: far more git than this one has left, so a
   * catch-up that ignored the lock would have landed by then.
   */
  it("waits for the checkout lock before catching up, and only on its own checkout", HANGS, async () => {
    const directory = await seeded();
    const elsewhere = await seeded();
    await landedElsewhere(directory, "merged.md");
    await landedElsewhere(elsewhere, "merged.md");
    const lock = gate();
    const holding = withCheckoutLock(directory, () => lock.opened);

    const waiting = githubRepoHost(locationOf(directory)).clone(PILOT);
    await githubRepoHost(locationOf(elsewhere)).clone(PILOT);

    assert.deepEqual(await committedFiles(elsewhere), ["merged.md", "seed.md"]);
    assert.deepEqual(
      await committedFiles(directory),
      ["seed.md"],
      "the clone caught up while its checkout was locked",
    );
    lock.open();
    await holding;
    await waiting;
    assert.deepEqual(await committedFiles(directory), ["merged.md", "seed.md"]);
  });

  it("leaves the checkout free for the next run when catching up is refused", HANGS, async () => {
    const directory = await seeded();
    await landedElsewhere(directory, "merged.md");
    await writeFile(path.join(directory, "local.md"), "local\n");
    await run("git", ["-C", directory, "add", "local.md"]);
    await run("git", ["-C", directory, "commit", "--message", "Local only"]);

    await assert.rejects(
      githubRepoHost(locationOf(directory)).clone(PILOT),
      /cannot be brought up to date/,
    );

    assert.equal(
      await withCheckoutLock(directory, async () => "ran"),
      "ran",
    );
  });

  it("refuses a checkout of somebody else's repo of the same name", async () => {
    const directory = await checkout("someone-else/pilot");

    await assert.rejects(
      githubRepoHost(locationOf(directory)).clone(PILOT),
      /is a checkout of .*someone-else\/pilot/,
    );
  });

  it("puts a checkout at owner/repo, so two owners' repos of a name are two directories", async () => {
    const directory = await checkout();
    const location = locationOf(directory);

    assert.equal(
      await githubRepoHost(location).clone(PILOT),
      path.join(location, "nadav-alon", "pilot"),
    );
  });

  it("does not mistake a plain directory inside a repo for a checkout", async () => {
    const directory = await checkout();
    const nested = path.join(directory, "nadav-alon", "pilot");
    await mkdir(nested, { recursive: true });

    // Cloning is what the adapter should decide to do here, and it needs a
    // network to do it; that it got that far is the assertion.
    await assert.rejects(
      githubRepoHost(directory).clone(PILOT),
      (error: Error) => !/is a checkout of/.test(error.message),
    );
  });
});

/**
 * Opening the pull request a completed run is handed over as.
 *
 * The push is real, against a bare repo on disk. The `gh` half is a stub on
 * PATH that records how it was called: what this adapter owes the developer is
 * a draft pull request against the ticket, and the arguments are where that
 * promise is either kept or broken.
 */
describe("opening a draft pull request for a completed run", () => {
  const TICKET: Ticket = {
    repo: PILOT,
    number: issueNumber(7),
    title: "Add the thing",
  };

  /**
   * The branch the managed clone is parked on. Deliberately not the remote's
   * default (`main`), which is the base every pull request here is opened
   * against: the checkout's own HEAD must not decide it.
   */
  const BASE = "release-2";
  const DEFAULT = "main";

  /**
   * A checkout carrying a branch of committed work, which is what the sandbox
   * fetches back when a run leaves commits behind. Left on `BASE`, where the
   * managed clone is parked; the pull request's base is `DEFAULT`.
   */
  async function ran(branch: string): Promise<Checkout> {
    const directory = await checkout();
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);

    await run("git", ["-C", directory, "switch", "--create", BASE]);
    await run("git", ["-C", directory, "push", "origin", BASE]);

    await run("git", ["-C", directory, "switch", "--create", branch]);
    await writeFile(path.join(directory, "thing.md"), "the thing\n");
    await run("git", ["-C", directory, "add", "thing.md"]);
    await run("git", ["-C", directory, "commit", "--message", "Add the thing"]);
    await run("git", ["-C", directory, "switch", BASE]);
    return directory;
  }

  /** The branch the run left its commits on, in every test here. */
  const RAN = "issue-7-add-the-thing";

  /**
   * The whole arrangement: a stubbed `gh` that answers with a pull request, a
   * checkout a run left commits in, and the pull request opened for it.
   *
   * Answers with the checkout and the stub, because what this adapter owes the
   * developer is split between the two: the push is visible in the checkout,
   * and the promise of a *draft* pull request against the ticket is kept or
   * broken in the arguments `gh` was handed.
   */
  async function openedFor(t: TestContext) {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await ran(RAN);

    const url = await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
    );
    const [call] = await gh.calls();
    return { directory, gh, url, call };
  }

  /** What the stubbed `gh` answers with, and so what the adapter should return. */
  const OPENED = "https://github.com/nadav-alon/pilot/pull/1";

  it("pushes the branch the run left its commits on", async (t) => {
    const { directory } = await openedFor(t);

    assert.deepEqual(await pushedFiles(directory, `origin/${RAN}`), [
      "seed.md",
      "thing.md",
    ]);
  });

  it("leaves the checkout on the branch it found it on", async (t) => {
    const { directory } = await openedFor(t);

    const { stdout } = await run("git", [
      "-C",
      directory,
      "branch",
      "--show-current",
    ]);
    assert.equal(stdout.trim(), BASE);
  });

  it("answers with the pull request it opened", async (t) => {
    const { url } = await openedFor(t);

    assert.deepEqual(url, { kind: "opened", pullRequest: OPENED });
  });

  it("opens it as a draft, from the run's branch", async (t) => {
    const { call } = await openedFor(t);

    assert.deepEqual(call?.slice(0, 2), ["pr", "create"]);
    assert.ok(call?.includes("--draft"));
    assert.equal(valueOf(call, "--head"), RAN);
  });

  it("opens it against the remote's default branch, not the checkout's own", async (t) => {
    const { call } = await openedFor(t);

    assert.equal(valueOf(call, "--base"), DEFAULT);
  });

  it("waits for the checkout lock before pushing, and only on its own checkout", HANGS, async (t) => {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await ran(RAN);
    const elsewhere = await ran(RAN);
    const lock = gate();
    const holding = withCheckoutLock(directory, () => lock.opened);

    const waiting = githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
    );
    await githubRepoHost().openDraftPullRequest(elsewhere, toBranch(RAN), TICKET);

    assert.deepEqual(await pushedFiles(elsewhere, `origin/${RAN}`), [
      "seed.md",
      "thing.md",
    ]);
    await assert.rejects(
      pushedFiles(directory, `origin/${RAN}`),
      "the branch was pushed while its checkout was locked",
    );
    assert.equal((await gh.calls()).length, 1);
    lock.open();
    await holding;
    await waiting;
    assert.deepEqual(await pushedFiles(directory, `origin/${RAN}`), [
      "seed.md",
      "thing.md",
    ]);
  });

  it("pushes and opens against the default branch when the checkout was detached after the run started", async (t) => {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await ran(RAN);
    // A session's `git checkout origin/HEAD` between the run's start and its
    // handover leaves `git branch --show-current` answering with nothing.
    await run("git", ["-C", directory, "checkout", "--detach"]);

    const opening = await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
    );

    assert.equal(opening.kind, "opened");
    assert.deepEqual(await pushedFiles(directory, `origin/${RAN}`), [
      "seed.md",
      "thing.md",
    ]);
    assert.equal(valueOf((await gh.calls())[0] ?? [], "--base"), DEFAULT);
  });

  it("refuses without pushing or calling gh when the checkout has no origin/HEAD", async (t) => {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await ran(RAN);
    await run("git", ["-C", directory, "remote", "set-head", "origin", "--delete"]);

    const opening = await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
    );

    assert.equal(opening.kind, "unpushed");
    assert.match(
      opening.kind === "unpushed" ? opening.failure : "",
      /no origin\/HEAD/,
    );
    await assert.rejects(pushedFiles(directory, `origin/${RAN}`));
    assert.deepEqual(await gh.calls(), []);
  });

  it("names the project the ticket lives in, rather than letting gh choose", async (t) => {
    const { call } = await openedFor(t);

    assert.equal(valueOf(call, "--repo"), PILOT);
  });

  it("leaves the developer's checkout untracked against the run's branch", async (t) => {
    const { directory } = await openedFor(t);

    // The branch is the agent's, pushed by name. Writing tracking config for
    // it would change a checkout this adapter promised only to read.
    await assert.rejects(
      run("git", ["-C", directory, "config", `branch.${RAN}.remote`]),
    );
  });

  /**
   * A checkout whose run branch the host already has, carrying something else
   * — which is what a re-cloned checkout cannot see, since it looks for a free
   * branch name among its own refs. Pushing the run's branch from it is refused.
   */
  async function takenOnHost(): Promise<Checkout> {
    const directory = await ran(RAN);
    await run("git", ["-C", directory, "push", "origin", RAN]);
    await run("git", ["-C", directory, "switch", RAN]);
    await writeFile(path.join(directory, "thing.md"), "something else\n");
    await run("git", [
      "-C",
      directory,
      "commit",
      "--all",
      "--amend",
      "--message",
      "Add the thing",
    ]);
    await run("git", ["-C", directory, "switch", BASE]);
    return directory;
  }

  it("says so when the branch cannot be pushed", async (t) => {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await takenOnHost();

    const opening = await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
    );

    assert.equal(opening.kind, "unpushed");
    assert.match(
      opening.kind === "unpushed" ? opening.failure : "",
      new RegExp(`Could not push ${RAN}`),
    );

    // Nothing was asked of GitHub: there is no pushed branch to open against.
    assert.deepEqual(await gh.calls(), []);
  });

  it("leaves the checkout free for the next run when the push is refused", HANGS, async (t) => {
    await recordingGh(t, `echo ${OPENED}`);
    const directory = await takenOnHost();

    await githubRepoHost().openDraftPullRequest(directory, toBranch(RAN), TICKET);

    assert.equal(await withCheckoutLock(directory, async () => "ran"), "ran");
  });

  it("references the ticket it was run for", async (t) => {
    const { call } = await openedFor(t);

    assert.match(valueOf(call, "--body") ?? "", /#7\b/);
  });

  it("never opens the pull request carrying turboable", async (t) => {
    const { call } = await openedFor(t);

    assert.ok(call);
    assert.ok(!call.includes(TURBOABLE_LABEL));
  });

  const BODY_WITHOUT_GIST = [
    "Closes #7.",
    "",
    "Implemented by the morning loop, in a sandbox, from the ticket above.",
    "It opens as a draft; the manager marks it ready once an apply-review pass on it finishes. Merging it is yours, unless its ticket is turboable, when the manager may merge it itself.",
  ].join("\n");

  it("opens with the closing body alone when the run carried no gist", async (t) => {
    const { call } = await openedFor(t);

    assert.equal(valueOf(call, "--body"), BODY_WITHOUT_GIST);
  });

  it("opens with the gist, a blank line, then the closing body, when the run carried one", async (t) => {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await ran(RAN);
    const gist = ticketGist("Adds a retry to the flaky upload step.");

    await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
      gist,
    );

    const [call] = await gh.calls();
    assert.equal(
      valueOf(call, "--body"),
      [gist, "", BODY_WITHOUT_GIST].join("\n"),
    );
  });

  it("opens with a blank line, the fixed nits heading, then the run's own list, when the run left any", async (t) => {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await ran(RAN);

    await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
      undefined,
      toNits("- the widget's name is misspelled two lines up"),
    );

    const [call] = await gh.calls();
    assert.equal(
      valueOf(call, "--body"),
      [
        BODY_WITHOUT_GIST,
        "",
        NIT_SECTION_HEADING,
        "- the widget's name is misspelled two lines up",
      ].join("\n"),
    );
  });

  it("opens with the gist first, then the closing body, then the nits heading, when the run carried both", async (t) => {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await ran(RAN);
    const gist = ticketGist("Adds a retry to the flaky upload step.");

    await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
      gist,
      toNits("- one nit"),
    );

    const [call] = await gh.calls();
    assert.equal(
      valueOf(call, "--body"),
      [gist, "", BODY_WITHOUT_GIST, "", NIT_SECTION_HEADING, "- one nit"].join(
        "\n",
      ),
    );
  });

  it("records an announceable ticket's verdict under the marker: the announcement, or none", async (t) => {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await ran(RAN);
    const ticket = { ...TICKET, announceable: true as const };

    await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      ticket,
      undefined,
      undefined,
      announcement("The board now shows what landed."),
    );
    await githubRepoHost().openDraftPullRequest(directory, toBranch(RAN), ticket);

    const [given, none] = await gh.calls();
    assert.equal(
      valueOf(given, "--body"),
      [BODY_WITHOUT_GIST, "", ANNOUNCEMENT_MARKER, "The board now shows what landed."].join("\n"),
    );
    assert.equal(
      valueOf(none, "--body"),
      [BODY_WITHOUT_GIST, "", ANNOUNCEMENT_MARKER, "none"].join("\n"),
    );
  });

  it("records no verdict on a ticket that is not announceable", async (t) => {
    const gh = await recordingGh(t, `echo ${OPENED}`);
    const directory = await ran(RAN);

    await githubRepoHost().openDraftPullRequest(directory, toBranch(RAN), TICKET);

    const [call] = await gh.calls();
    assert.doesNotMatch(valueOf(call, "--body") ?? "", /Announcement/);
  });

  it("never promotes it out of draft, and never merges it", async (t) => {
    const { gh } = await openedFor(t);

    // Everything this adapter asked GitHub to do, not just the first thing:
    // a second call is exactly how a draft would stop being one.
    const commands = (await gh.calls()).map((call) =>
      call.slice(0, 2).join(" "),
    );
    assert.deepEqual(commands, ["pr create"]);
  });

  it("says where the commits are when the pull request cannot be opened", async (t) => {
    await recordingGh(t, "echo 'pull requests are disabled' >&2\nexit 1");
    const directory = await ran(RAN);

    const opening = await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
    );

    // Pushed, not unpushed: the branch is on the host, and that is where the
    // developer will look for it.
    assert.equal(opening.kind, "pushed");
    // The base, since a base the host does not have is the likeliest reason
    // `gh` refused, and it is not visible from the raw failure.
    assert.match(
      opening.kind === "pushed" ? opening.failure : "",
      new RegExp(`${DEFAULT}.*pull requests are disabled`, "s"),
    );

    // The push happened before the pull request was asked for, so the work is
    // on the host and the message is what tells the developer where.
    assert.deepEqual(await pushedFiles(directory, `origin/${RAN}`), [
      "seed.md",
      "thing.md",
    ]);
  });

  it("reports pushed rather than unpushed, when gh answers with something that is not a pull request URL", async (t) => {
    await recordingGh(t, "echo 'something went sideways'");
    const directory = await ran(RAN);

    const opening = await githubRepoHost().openDraftPullRequest(
      directory,
      toBranch(RAN),
      TICKET,
    );

    assert.equal(opening.kind, "pushed");
    assert.deepEqual(await pushedFiles(directory, `origin/${RAN}`), [
      "seed.md",
      "thing.md",
    ]);
  });
});

/**
 * The paths a run's own branch changed, relative to its base — read before
 * deciding whether to open a pull request at all, so a diff touching a
 * uniform file can be caught first.
 */
describe("reading the paths a run's branch changed", () => {
  const BASE = "release-2";
  const RAN = "issue-7-add-the-thing";

  /**
   * A checkout with `BASE` cut from `main` and `RAN` cut from `BASE`,
   * carrying one commit that writes every path in `paths`. Parked on `BASE`, as
   * the sandbox leaves a checkout; the diff's base is the remote's default.
   */
  async function ran(paths: Record<string, string>): Promise<Checkout> {
    const directory = await checkout();
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);

    await run("git", ["-C", directory, "switch", "--create", BASE]);
    await run("git", ["-C", directory, "push", "origin", BASE]);

    await run("git", ["-C", directory, "switch", "--create", RAN]);
    for (const [file, contents] of Object.entries(paths)) {
      await writeFile(path.join(directory, file), contents);
      await run("git", ["-C", directory, "add", file]);
    }
    await run("git", ["-C", directory, "commit", "--message", "Add the thing"]);
    await run("git", ["-C", directory, "switch", BASE]);
    return directory;
  }

  it("names the path a run's own commit touched", async () => {
    const directory = await ran({ "thing.md": "the thing\n" });

    assert.deepEqual(
      await githubRepoHost().readChangedPaths(directory, toBranch(RAN)),
      ["thing.md"],
    );
  });

  it("names every path a multi-file commit touched", async () => {
    const directory = await ran({
      "thing.md": "the thing\n",
      "other.md": "the other thing\n",
    });

    assert.deepEqual(
      (await githubRepoHost().readChangedPaths(directory, toBranch(RAN))).sort(),
      ["other.md", "thing.md"],
    );
  });

  it("names nothing for a branch that never diverged from the checkout's own", async () => {
    const directory = await checkout();
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);
    await run("git", ["-C", directory, "branch", RAN]);

    assert.deepEqual(
      await githubRepoHost().readChangedPaths(directory, toBranch(RAN)),
      [],
    );
  });

  it("refuses to read the diff when the checkout has no origin/HEAD", async () => {
    const directory = await ran({ "thing.md": "the thing\n" });
    await run("git", ["-C", directory, "remote", "set-head", "origin", "--delete"]);

    await assert.rejects(
      githubRepoHost().readChangedPaths(directory, toBranch(RAN)),
      /no origin\/HEAD/,
    );
  });

  it("reads the diff against the default branch when the checkout was detached", async () => {
    const directory = await ran({ "thing.md": "the thing\n" });
    await run("git", ["-C", directory, "checkout", "--detach"]);

    assert.deepEqual(
      await githubRepoHost().readChangedPaths(directory, toBranch(RAN)),
      ["thing.md"],
    );
  });
});

describe("discarding a failed run's branch", () => {
  const FAILED = toBranch("issue-7-add-the-thing");

  /** A checkout with a commit behind it, as a project the loop works has. */
  async function seeded(): Promise<Checkout> {
    const directory = await checkout();
    await writeFile(path.join(directory, "seed.md"), "seed\n");
    await githubRepoHost().commitAndPush(directory, "Seed", ["seed.md"]);
    return directory;
  }

  /**
   * A branch carrying a commit that is on no other branch — what the sandbox
   * fetches back after the agent has committed, built here with plumbing so
   * that no checkout has to move to make it.
   */
  async function unmerged(directory: string, name: string): Promise<void> {
    const head = await revision(directory, "HEAD");
    const tree = await revision(directory, "HEAD^{tree}");
    const { stdout } = await run("git", [
      "-C",
      directory,
      "commit-tree",
      tree,
      "-p",
      head,
      "-m",
      "what the agent committed",
    ]);
    await run("git", ["-C", directory, "branch", name, stdout.trim()]);
  }

  async function revision(directory: string, of: string): Promise<string> {
    const { stdout } = await run("git", ["-C", directory, "rev-parse", of]);
    return stdout.trim();
  }

  async function branchesIn(directory: string): Promise<string[]> {
    const { stdout } = await run("git", [
      "-C",
      directory,
      "branch",
      "--format=%(refname:short)",
    ]);
    return stdout.split("\n").filter((line) => line !== "");
  }

  it("deletes the branch, unmerged commits and all", async () => {
    const directory = await seeded();
    await unmerged(directory, FAILED);
    // Merged branches delete either way; only an unmerged one proves the work
    // is actually being thrown away rather than tidied up after a merge.
    const { stdout: unmergedBranches } = await run("git", [
      "-C",
      directory,
      "branch",
      "--format=%(refname:short)",
      "--no-merged",
      "HEAD",
    ]);
    assert.match(unmergedBranches, new RegExp(FAILED));

    await githubRepoHost().discardBranch(directory, FAILED);

    assert.deepEqual(await branchesIn(directory), ["main"]);
  });

  it("says nothing about a branch the run never left, since it committed nothing", async () => {
    const directory = await seeded();

    await githubRepoHost().discardBranch(directory, FAILED);

    assert.deepEqual(await branchesIn(directory), ["main"]);
  });

  it("waits for the checkout lock before deleting, and only on its own checkout", HANGS, async () => {
    const directory = await seeded();
    const elsewhere = await seeded();
    await unmerged(directory, FAILED);
    await unmerged(elsewhere, FAILED);
    const lock = gate();
    const holding = withCheckoutLock(directory, () => lock.opened);

    const waiting = githubRepoHost().discardBranch(directory, FAILED);
    await githubRepoHost().discardBranch(elsewhere, FAILED);

    assert.deepEqual(await branchesIn(elsewhere), ["main"]);
    assert.deepEqual(
      await branchesIn(directory),
      [FAILED, "main"],
      "the branch was deleted while its checkout was locked",
    );
    lock.open();
    await holding;
    await waiting;
    assert.deepEqual(await branchesIn(directory), ["main"]);
  });

  it("leaves the checkout free for the next run when deleting is refused", HANGS, async () => {
    const directory = await seeded();
    await unmerged(directory, FAILED);
    // Git will not delete the branch a checkout is on.
    await run("git", ["-C", directory, "switch", FAILED]);

    await assert.rejects(
      githubRepoHost().discardBranch(directory, FAILED),
    );

    assert.equal(
      await withCheckoutLock(directory, async () => "ran"),
      "ran",
    );
  });

  it("leaves every other branch where it was", async () => {
    const directory = await seeded();
    await unmerged(directory, FAILED);
    await unmerged(directory, "issue-9-something-else");

    await githubRepoHost().discardBranch(directory, FAILED);

    assert.deepEqual(await branchesIn(directory), [
      "issue-9-something-else",
      "main",
    ]);
  });
});

describe("reading a pull request's apply-review answers", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );
  const SINCE = new Date("2026-09-15T00:00:00Z");

  const BEFORE = "2026-09-14T00:00:00Z";
  const BEFORE_SINCE = "2026-09-14T12:00:00Z";
  const AFTER = "2026-09-15T01:00:00Z";
  const LATER = "2026-09-15T02:00:00Z";

  const DEVELOPER = "the-developer";

  /** A comment or review's author: the developer unless a test names another. */
  interface Authored {
    author?: string;
  }

  interface Comment extends Authored {
    body: string;
    createdAt: string;
  }

  const authored = <T extends Authored>({ author = DEVELOPER, ...rest }: T) => ({
    ...rest,
    author: { login: author },
  });

  /** What `gh api graphql` answers with for a pull request carrying these. */
  function response({
    reviewThreads = [],
    reviews = [],
    comments = [],
  }: {
    reviewThreads?: {
      isResolved: boolean;
      path?: string;
      line?: number | null;
      comments: Comment[];
    }[];
    reviews?: (Authored & { body: string; submittedAt: string | null })[];
    comments?: Comment[];
  }): string {
    return JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: reviewThreads.map((thread) => ({
                isResolved: thread.isResolved,
                path: thread.path ?? "src/index.ts",
                line: thread.line === undefined ? 3 : thread.line,
                comments: { nodes: thread.comments.map(authored) },
              })),
            },
            reviews: { nodes: reviews.map(authored) },
            comments: { nodes: comments.map(authored) },
          },
        },
      },
    });
  }

  const ASKED: Comment = { body: "Please fix this.", createdAt: BEFORE };

  function marked(body: string, createdAt = AFTER): Comment {
    return { body: `${body}\n${APPLY_REVIEW_MARKER}`, createdAt };
  }

  /** `gh` signed in as the developer, answering the pull request query with `answer`. */
  const signedIn = (answer: string) =>
    `if [ "$2" = user ]; then echo ${DEVELOPER}; else cat <<'JSON'\n${answer}\nJSON\nfi`;

  async function answersTo(t: TestContext, answer: string) {
    await recordingGh(t, signedIn(answer));
    return githubRepoHost().readApplyReviewAnswers(PULL_REQUEST, SINCE);
  }

  const RESPONSE = response({
    reviewThreads: [{ isResolved: false, comments: [ASKED] }],
  });

  it("counts the applied reply on a review thread the skill resolved, without reading that thread as unanswered", async (t) => {
    const answers = await answersTo(
      t,
      response({
        reviewThreads: [
          { isResolved: true, comments: [ASKED, marked("Applied in abc123: brand the id")] },
          { isResolved: false, comments: [ASKED, marked("Declined: out of scope")] },
          { isResolved: false, comments: [ASKED] },
        ],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 1,
      declinedSince: 1,
      unanswered: 1,
      skipped: [],
    });
  });

  it("does not let one marked reply answer two review bodies", async (t) => {
    const answers = await answersTo(
      t,
      response({
        reviews: [
          { body: "", submittedAt: BEFORE },
          { body: "Rename the helper.", submittedAt: BEFORE },
          { body: "Add a test for the draft case.", submittedAt: BEFORE },
        ],
        comments: [marked("Declined: out of scope")],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 0,
      declinedSince: 1,
      unanswered: 1,
      skipped: [],
    });
  });

  it("skips another account's review thread and review body instead of reading them as unanswered, naming each by author and location", async (t) => {
    const answers = await answersTo(
      t,
      response({
        reviewThreads: [
          {
            isResolved: false,
            path: "src/b.ts",
            line: 9,
            comments: [{ ...ASKED, author: "reviewer-bot" }],
          },
        ],
        reviews: [{ author: "someone-else", body: "Rename the helper.", submittedAt: BEFORE }],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 0,
      declinedSince: 0,
      unanswered: 0,
      skipped: [
        { author: "reviewer-bot", location: "src/b.ts:9" },
        { author: "someone-else", location: "review body" },
      ],
    });
  });

  it("reads a thread of the developer's alongside another account's as the only unanswered one", async (t) => {
    const answers = await answersTo(
      t,
      response({
        reviewThreads: [
          { isResolved: false, comments: [ASKED] },
          { isResolved: false, comments: [{ ...ASKED, author: "reviewer-bot" }] },
        ],
      }),
    );

    assert.equal(answers.unanswered, 1);
    assert.equal(answers.skipped.length, 1);
  });

  it("asks `gh` which account is signed in, and takes that one as the developer", async (t) => {
    const gh = await recordingGh(
      t,
      `if [ "$2" = user ]; then echo reviewer-bot; else cat <<'JSON'\n${response({ reviewThreads: [{ isResolved: false, comments: [{ ...ASKED, author: "reviewer-bot" }] }] })}\nJSON\nfi`,
    );

    const answers = await githubRepoHost().readApplyReviewAnswers(PULL_REQUEST, SINCE);

    assert.ok(callWith(await gh.calls(), "user", "--jq", ".login"));
    assert.equal(answers.unanswered, 1);
  });

  it("answers a review body's thread with a marked reply that opens with no quote at all", async (t) => {
    const answers = await answersTo(
      t,
      response({
        reviews: [{ body: "Rename the helper.", submittedAt: BEFORE }],
        comments: [marked("Applied in abc123: renamed it")],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 1,
      declinedSince: 0,
      unanswered: 0,
      skipped: [],
    });
  });

  it("reopens a review body's thread when a later unmarked comment quotes it", async (t) => {
    const answers = await answersTo(
      t,
      response({
        reviews: [{ body: "Rename the helper.", submittedAt: BEFORE }],
        comments: [
          marked("Applied in abc123: renamed it"),
          { body: "> Rename the helper.\n\nStill the old name.", createdAt: LATER },
        ],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 1,
      declinedSince: 0,
      unanswered: 1,
      skipped: [],
    });
  });

  it("does not let a later comment quoting no review reopen a review body's thread", async (t) => {
    const answers = await answersTo(
      t,
      response({
        reviews: [{ body: "Rename the helper.", submittedAt: BEFORE }],
        comments: [
          marked("Applied in abc123: renamed it"),
          { body: "The morning loop finished this ticket.", createdAt: LATER },
        ],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 1,
      declinedSince: 0,
      unanswered: 0,
      skipped: [],
    });
  });

  it("answers a reopened review body's thread with the next marked reply", async (t) => {
    const answers = await answersTo(
      t,
      response({
        reviews: [{ body: "Rename the helper.", submittedAt: BEFORE }],
        comments: [
          marked("Applied in abc123: renamed it", BEFORE_SINCE),
          { body: "> Rename the helper.\n\nStill the old name.", createdAt: AFTER },
          marked("Applied in def456: renamed the export too", LATER),
        ],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 1,
      declinedSince: 0,
      unanswered: 0,
      skipped: [],
    });
  });

  it("counts a marked reply posted after every review body already has one", async (t) => {
    const answers = await answersTo(
      t,
      response({
        reviews: [{ body: "Rename the helper.", submittedAt: BEFORE }],
        comments: [
          marked("Applied in abc123: renamed it", BEFORE_SINCE),
          marked("Declined: the export keeps its name", AFTER),
        ],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 0,
      declinedSince: 1,
      unanswered: 0,
      skipped: [],
    });
  });

  it("does not let a marked reply posted before the review body answer it", async (t) => {
    const beforeReview = "2026-09-15T00:30:00Z";

    const answers = await answersTo(
      t,
      response({
        reviews: [{ body: "Rename the helper.", submittedAt: AFTER }],
        comments: [marked("Applied in abc123: unrelated work", beforeReview)],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 0,
      declinedSince: 0,
      unanswered: 1,
      skipped: [],
    });
  });

  it("answers a review body's thread with a reply that abridges its quote", async (t) => {
    // A review body and the skill's reply to it, as posted on pull request 195.
    const reviewBody = [
      "Two-axis review (standards + spec against #123). Three findings: two are inline, one is here because the line it concerns isn't in the diff.",
      "",
      '**Spec, acceptance criterion 4 — `CONTEXT.md:158`, untouched by this PR.** The criterion is "No other entry still says the loop works one iteration or one project at a time." **Infrastructure failure** still ends:',
      "",
      "> The invocation carries on to its next iteration.",
      "",
      'That\'s the serial reading. With a concurrency limit above 1 the other iterations were never stopped, so there is no "next" one to carry on to — what the entry means is that the invocation doesn\'t stand down. `The invocation carries on.` would say it, and is the wording **Handover** (line 202) already uses.',
    ].join("\n");

    const reply = [
      "> **Spec, acceptance criterion 4 — `CONTEXT.md:158`, untouched by this PR.** [...] `The invocation carries on.` would say it, and is the wording **Handover** (line 202) already uses.",
      "",
      'Applied in 248689b: changed Infrastructure failure\'s closing sentence from "The invocation carries on to its next iteration." to "The invocation carries on.", matching Handover\'s wording. Agreed this was in scope of AC4 even though the line wasn\'t touched by the original diff.',
    ].join("\n");

    const answers = await answersTo(
      t,
      response({
        reviews: [{ body: reviewBody, submittedAt: BEFORE }],
        comments: [marked(reply)],
      }),
    );

    assert.deepEqual(answers, {
      appliedSince: 1,
      declinedSince: 0,
      unanswered: 0,
      skipped: [],
    });
  });

  it("names the field a response it cannot read is missing", async (t) => {
    await recordingGh(
      t,
      signedIn('{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[]},"reviews":{"nodes":[]}}}}}'),
    );

    await assert.rejects(
      githubRepoHost().readApplyReviewAnswers(PULL_REQUEST, SINCE),
      /"comments" must be an object/,
    );
  });

  it("asks the pull request named by its own URL, not a repo it has to guess", async (t) => {
    const gh = await recordingGh(t, signedIn(RESPONSE));

    await githubRepoHost().readApplyReviewAnswers(PULL_REQUEST, SINCE);

    const call = callWith(await gh.calls(), "graphql");
    assert.ok(call?.includes("owner=nadav-alon"));
    assert.ok(call?.includes("repo=pilot"));
    assert.ok(call?.includes("pr=7"));
  });
});

describe("checking a pull request for posted review findings", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );
  const SINCE = new Date("2026-09-15T00:00:00Z");
  const BEFORE = "2026-09-14T00:00:00Z";
  const AFTER = "2026-09-15T01:00:00Z";

  const FINDING = {
    path: "src/thing.ts",
    line: 3,
    body: "Missing a null check here.",
  };

  /** `entries`, as one page of `--paginate --slurp`'s outer array. */
  function comments(entries: Record<string, unknown>[]): string {
    return JSON.stringify([entries]);
  }

  async function checkedWith(t: TestContext, entries: Record<string, unknown>[]) {
    await recordingGh(t, `cat <<'JSON'\n${comments(entries)}\nJSON`);
    return githubRepoHost().hasReviewFindings(PULL_REQUEST, SINCE);
  }

  /**
   * `FINDING`'s own keys are exactly `REVIEW_FINDING_FIELDS` — the same
   * declaration the review prompt's posting instruction is rendered from
   * (`reviewFindingTemplate`, `container-sandbox.test.ts`) — so this check
   * accepting `FINDING` is evidence it accepts what that prompt asks the
   * reviewer to post, not a coincidentally similar shape of this test's own.
   */
  it("checks for exactly the fields REVIEW_FINDING_FIELDS declares", () => {
    assert.deepEqual(Object.keys(FINDING).sort(), [...REVIEW_FINDING_FIELDS].sort());
  });

  it("finds a finding posted after the read's instant", async (t) => {
    const found = await checkedWith(t, [{ ...FINDING, created_at: AFTER }]);

    assert.equal(found, true);
  });

  it("does not find one posted before the read's instant", async (t) => {
    const found = await checkedWith(t, [{ ...FINDING, created_at: BEFORE }]);

    assert.equal(found, false);
  });

  it("does not count a comment missing the finding's own shape, whatever else it carries", async (t) => {
    const found = await checkedWith(t, [{ body: "LGTM", created_at: AFTER }]);

    assert.equal(found, false);
  });

  it("reads the pull request's own inline review comments, named by its own URL, across every page", async (t) => {
    const gh = await recordingGh(t, `cat <<'JSON'\n${comments([])}\nJSON`);

    await githubRepoHost().hasReviewFindings(PULL_REQUEST, SINCE);

    assert.deepEqual(callWith(await gh.calls(), "api"), [
      "api",
      "repos/nadav-alon/pilot/pulls/7/comments",
      "--paginate",
      "--slurp",
    ]);
  });

  it("finds a finding on a page past the first", async (t) => {
    await recordingGh(
      t,
      `cat <<'JSON'\n${JSON.stringify([[], [{ ...FINDING, created_at: AFTER }]])}\nJSON`,
    );

    const found = await githubRepoHost().hasReviewFindings(PULL_REQUEST, SINCE);

    assert.equal(found, true);
  });
});

describe("checking a pull request for a posted review", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );
  const SINCE = new Date("2026-09-15T00:00:00Z");
  const BEFORE = "2026-09-14T00:00:00Z";
  const AFTER = "2026-09-15T01:00:00Z";

  /** `entries`, as one page of `--paginate --slurp`'s outer array. */
  function reviews(entries: Record<string, unknown>[]): string {
    return JSON.stringify([entries]);
  }

  async function checkedWith(t: TestContext, entries: Record<string, unknown>[]) {
    await recordingGh(t, `cat <<'JSON'\n${reviews(entries)}\nJSON`);
    return githubRepoHost().hasPostedReview(PULL_REQUEST, SINCE);
  }

  it("finds a review with no comments submitted after the read's instant", async (t) => {
    const found = await checkedWith(t, [
      { body: "", state: "COMMENTED", submitted_at: AFTER },
    ]);

    assert.equal(found, true);
  });

  it("does not find one submitted before the read's instant", async (t) => {
    const found = await checkedWith(t, [
      { body: "", state: "COMMENTED", submitted_at: BEFORE },
    ]);

    assert.equal(found, false);
  });

  it("does not count a pending review with no submitted_at", async (t) => {
    const found = await checkedWith(t, [{ body: "", state: "PENDING", submitted_at: null }]);

    assert.equal(found, false);
  });

  it("does not count a review dismissed since it was submitted", async (t) => {
    const found = await checkedWith(t, [
      { body: "", state: "DISMISSED", submitted_at: AFTER },
    ]);

    assert.equal(found, false);
  });

  it("finds a review on a page past the first", async (t) => {
    await recordingGh(
      t,
      `cat <<'JSON'\n${JSON.stringify([[], [{ body: "", state: "COMMENTED", submitted_at: AFTER }]])}\nJSON`,
    );

    const found = await githubRepoHost().hasPostedReview(PULL_REQUEST, SINCE);

    assert.equal(found, true);
  });

  it("reads the pull request's own reviews, named by its own URL, across every page", async (t) => {
    const gh = await recordingGh(t, `cat <<'JSON'\n${reviews([])}\nJSON`);

    await githubRepoHost().hasPostedReview(PULL_REQUEST, SINCE);

    assert.deepEqual(callWith(await gh.calls(), "api"), [
      "api",
      "repos/nadav-alon/pilot/pulls/7/reviews",
      "--paginate",
      "--slurp",
    ]);
  });
});

describe("marking a pull request ready for review", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  /** A `gh` that reports the pull request as a draft, or not. */
  const reportingDraft = (isDraft: boolean) =>
    `if [ "$2" = view ]; then echo ${isDraft}; fi`;

  it("marks the draft pull request named by its own URL ready", async (t) => {
    const gh = await recordingGh(t, reportingDraft(true));

    await githubRepoHost().markPullRequestReady(PULL_REQUEST);

    assert.deepEqual(callWith(await gh.calls(), "ready"), [
      "pr",
      "ready",
      PULL_REQUEST,
    ]);
  });

  it("leaves a pull request that is not a draft as it was, without an error", async (t) => {
    const gh = await recordingGh(t, reportingDraft(false));

    await githubRepoHost().markPullRequestReady(PULL_REQUEST);

    assert.equal(callWith(await gh.calls(), "ready"), undefined);
  });
});

describe("reading whether a pull request is a draft", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  it("answers true for a draft", async (t) => {
    await recordingGh(t, `if [ "$2" = view ]; then echo true; fi`);
    assert.equal(await githubRepoHost().isPullRequestDraft(PULL_REQUEST), true);
  });

  it("answers false for a pull request that is not a draft", async (t) => {
    await recordingGh(t, `if [ "$2" = view ]; then echo false; fi`);
    assert.equal(await githubRepoHost().isPullRequestDraft(PULL_REQUEST), false);
  });

  it("refuses an answer that is neither true nor false", async (t) => {
    await recordingGh(t, `if [ "$2" = view ]; then echo maybe; fi`);
    await assert.rejects(githubRepoHost().isPullRequestDraft(PULL_REQUEST), /isDraft/);
  });
});

describe("demoting a pull request's closing reference", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );
  const TICKET: Ticket = {
    repo: PILOT,
    number: issueNumber(12),
    title: "Cut a release",
  };

  /** A `gh` that answers `pr view --json body` with `body`, for `pr edit` to be checked against. */
  const reportingBody = (body: string) =>
    `if [ "$2" = view ]; then cat <<'JSON'\n${JSON.stringify({ body })}\nJSON\nfi`;

  it("rewrites the ticket's closing line to a non-closing reference", async (t) => {
    const gh = await recordingGh(
      t,
      reportingBody(
        ["Closes #12.", "", "Implemented by the morning loop."].join("\n"),
      ),
    );

    await githubRepoHost().demoteClosingReference(PULL_REQUEST, TICKET);

    assert.equal(
      valueOf(callWith(await gh.calls(), "edit"), "--body"),
      ["Part of #12.", "", "Implemented by the morning loop."].join("\n"),
    );
  });

  it("throws, rather than closing silently on merge, when the body carries neither line", async (t) => {
    const gh = await recordingGh(t, reportingBody("Some other body entirely."));

    await assert.rejects(
      githubRepoHost().demoteClosingReference(PULL_REQUEST, TICKET),
      /body carries neither/,
    );

    assert.equal(callWith(await gh.calls(), "edit"), undefined);
  });

  it("leaves a body already demoted alone, rather than doubling up", async (t) => {
    const gh = await recordingGh(t, reportingBody("Part of #12."));

    await githubRepoHost().demoteClosingReference(PULL_REQUEST, TICKET);

    assert.equal(callWith(await gh.calls(), "edit"), undefined);
  });

  it("throws naming the pull request when gh answers with something outside the declared shape", async (t) => {
    await recordingGh(t, `if [ "$2" = view ]; then echo 'not json'; fi`);

    await assert.rejects(
      githubRepoHost().demoteClosingReference(PULL_REQUEST, TICKET),
      new RegExp(`gh pr view ${PULL_REQUEST}: did not return JSON`),
    );
  });
});

describe("posting a comment on a pull request", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  it("posts the comment's body on the pull request named by its own URL", async (t) => {
    const gh = await recordingGh(t, ":");

    await githubRepoHost().postComment(PULL_REQUEST, APPLY_REVIEW_COMMENT);

    assert.deepEqual(callWith(await gh.calls(), "pr", "comment"), [
      "pr",
      "comment",
      PULL_REQUEST,
      "--body",
      APPLY_REVIEW_COMMENT,
    ]);
  });

  it("rejects with gh's own error when the comment could not be posted", async (t) => {
    await recordingGh(t, "echo 'pull request is locked' >&2\nexit 1");

    await assert.rejects(
      githubRepoHost().postComment(PULL_REQUEST, APPLY_REVIEW_COMMENT),
      /pull request is locked/,
    );
  });
});

describe("merging a pull request", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  /** A `gh` that reports the pull request's own state to `pr view`. */
  const reportingState = (state: string) =>
    `if [ "$2" = view ]; then echo ${state}; fi`;

  it("merges the pull request named by its own URL with a merge commit, deleting its branch in its own repo", async (t) => {
    const gh = await recordingGh(t, reportingState("OPEN"));

    await githubRepoHost().mergePullRequest(PULL_REQUEST);

    assert.deepEqual(callWith(await gh.calls(), "pr", "merge"), [
      "pr",
      "merge",
      PULL_REQUEST,
      "--merge",
      "--delete-branch",
      "--repo",
      "nadav-alon/pilot",
    ]);
  });

  it("merges with the trailer as the body when given one, and with no body otherwise", async (t) => {
    const gh = await recordingGh(t, reportingState("OPEN"));

    await githubRepoHost().mergePullRequest(PULL_REQUEST, undefined, mergeTrailer("Grant-Record: nadav-alon/pilot#7"));
    await githubRepoHost().mergePullRequest(PULL_REQUEST);

    const merges = (await gh.calls()).filter((call) => call.includes("merge"));
    assert.equal(valueOf(merges[0] ?? [], "--body"), "Grant-Record: nadav-alon/pilot#7");
    assert.equal((merges[1] ?? []).includes("--body"), false);
  });

  it("pins the merge to the head it is given, so a later push makes the host refuse it", async (t) => {
    const gh = await recordingGh(t, reportingState("OPEN"));

    await githubRepoHost().mergePullRequest(PULL_REQUEST, "abc123");

    assert.equal(valueOf(callWith(await gh.calls(), "pr", "merge"), "--match-head-commit"), "abc123");
  });

  it("rejects naming the pull request when the host refuses to merge it", async (t) => {
    await recordingGh(
      t,
      [
        `if [ "$2" = view ]; then echo OPEN; exit 0; fi`,
        `echo 'Pull Request is not mergeable' >&2`,
        `exit 1`,
      ].join("\n"),
    );

    await assert.rejects(
      githubRepoHost().mergePullRequest(PULL_REQUEST),
      /Could not merge .*pull\/7: Pull Request is not mergeable/,
    );
  });

  it("rejects naming the pull request when it is already merged, without ever calling gh pr merge", async (t) => {
    const gh = await recordingGh(t, reportingState("MERGED"));

    await assert.rejects(
      githubRepoHost().mergePullRequest(PULL_REQUEST),
      /Could not merge .*pull\/7: already merged/,
    );
    assert.equal(callWith(await gh.calls(), "pr", "merge"), undefined);
  });
});

describe("labelling a pull request", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  it("creates the label in the pull request's own repo, then adds it", async (t) => {
    const gh = await recordingGh(t, ":");

    await githubRepoHost().labelPullRequest(PULL_REQUEST, REVIEWED_LABEL);

    const calls = await gh.calls();
    assert.deepEqual(
      calls.map((call) => call[0]),
      ["label", "pr"],
    );
    assert.deepEqual(callWith(calls, "label", "create"), [
      "label",
      "create",
      REVIEWED_LABEL,
      "--repo",
      "nadav-alon/pilot",
    ]);
    assert.deepEqual(callWith(calls, "pr", "edit"), [
      "pr",
      "edit",
      PULL_REQUEST,
      "--add-label",
      REVIEWED_LABEL,
    ]);
  });

  it("still adds the label when the repo already has it", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `if [ "$1 $2" = "label create" ]; then`,
        `  echo 'a label with that name already exists' >&2`,
        `  exit 1`,
        `fi`,
      ].join("\n"),
    );

    await githubRepoHost().labelPullRequest(PULL_REQUEST, APPLIED_REVIEW_LABEL);

    assert.deepEqual(callWith(await gh.calls(), "pr", "edit"), [
      "pr",
      "edit",
      PULL_REQUEST,
      "--add-label",
      APPLIED_REVIEW_LABEL,
    ]);
  });

  it("rejects with gh's own error when adding the label fails", async (t) => {
    await recordingGh(
      t,
      [
        `if [ "$1 $2" = "pr edit" ]; then`,
        `  echo 'label not found' >&2`,
        `  exit 1`,
        `fi`,
      ].join("\n"),
    );

    await assert.rejects(
      githubRepoHost().labelPullRequest(PULL_REQUEST, REVIEWED_LABEL),
      /label not found/,
    );
  });

  it("does not reject when the pull request already carries the label", async (t) => {
    const gh = await recordingGh(t, ":");

    await githubRepoHost().labelPullRequest(PULL_REQUEST, REVIEWED_LABEL);
    await assert.doesNotReject(
      githubRepoHost().labelPullRequest(PULL_REQUEST, REVIEWED_LABEL),
    );

    assert.equal(
      (await gh.calls()).filter(
        (call) => call[0] === "pr" && call[1] === "edit",
      ).length,
      2,
    );
  });

  it("rejects with gh's own error when creating the label fails for a reason other than it already existing", async (t) => {
    await recordingGh(
      t,
      [
        `if [ "$1 $2" = "label create" ]; then`,
        `  echo 'HTTP 401: Bad credentials' >&2`,
        `  exit 1`,
        `fi`,
      ].join("\n"),
    );

    await assert.rejects(
      githubRepoHost().labelPullRequest(PULL_REQUEST, REVIEWED_LABEL),
      /Bad credentials/,
    );
  });
});

describe("whether a pull request's branch needs a rebase", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  /** No delay between retries, so a test with several stays as fast as one with none. */
  const NO_WAIT = async () => {};

  /**
   * A `gh` that answers `mergeable` with each of `statuses` in turn, then
   * repeats the last — tracked with a counter file, since each read is a
   * fresh process with nothing else to remember its call count by. A status
   * written `MERGEABLE+3` is a mergeable pull request three commits behind
   * its base, as the compare API reports it.
   */
  async function answering(t: TestContext, ...statuses: string[]) {
    const counter = path.join(
      await mkdtemp(path.join(tmpdir(), "merge-status-")),
      "n",
    );
    const reading = (status: string) => {
      const [mergeable, behindBy = "0"] = status.split("+");
      return `echo '{"mergeable":"${mergeable}","baseRefName":"main","headRefOid":"abc123","behindBy":${behindBy}}'`;
    };
    const cases = statuses
      .map((status, index) => `  ${index}) ${reading(status)} ;;`)
      .join("\n");
    const last = statuses.at(-1) ?? "";
    return recordingGh(
      t,
      [
        `if [ "$1" = api ]; then`,
        `  echo "${last.split("+")[1] ?? 0}"`,
        `  exit 0`,
        `fi`,
        `n=$(cat "${counter}" 2>/dev/null || echo 0)`,
        `echo $((n + 1)) > "${counter}"`,
        `case "$n" in`,
        cases,
        `  *) ${reading(last)} ;;`,
        `esac`,
      ].join("\n"),
    );
  }

  it("says a conflicting pull request needs a rebase", async (t) => {
    await answering(t, "CONFLICTING");

    assert.equal(
      await githubRepoHost(undefined, NO_WAIT).needsRebase(PULL_REQUEST),
      true,
    );
  });

  it("says a clean pull request does not need a rebase", async (t) => {
    await answering(t, "MERGEABLE");

    assert.equal(
      await githubRepoHost(undefined, NO_WAIT).needsRebase(PULL_REQUEST),
      false,
    );
  });

  it("says a pull request behind its base, without conflicts, needs a rebase", async (t) => {
    await answering(t, "MERGEABLE+2");

    assert.equal(
      await githubRepoHost(undefined, NO_WAIT).needsRebase(PULL_REQUEST),
      true,
    );
  });

  it("retries a pull request that answers unknown before it settles", async (t) => {
    await answering(t, "UNKNOWN", "UNKNOWN", "CONFLICTING");

    assert.equal(
      await githubRepoHost(undefined, NO_WAIT).needsRebase(PULL_REQUEST),
      true,
    );
  });

  it("throws, naming the pull request and the unsettled status, once retries are exhausted", async (t) => {
    await answering(t, "UNKNOWN");

    await assert.rejects(
      githubRepoHost(undefined, NO_WAIT).needsRebase(PULL_REQUEST),
      (error: unknown) => {
        assert.ok(error instanceof MergeabilityUnknown);
        assert.equal(error.pullRequest, PULL_REQUEST);
        assert.equal(error.lastStatus, "unknown");
        return true;
      },
    );
  });

  it("asks about one pull request at a time, never gh pr list", async (t) => {
    const gh = await answering(t, "MERGEABLE");

    await githubRepoHost(undefined, NO_WAIT).needsRebase(PULL_REQUEST);

    const calls = await gh.calls();
    assert.deepEqual(
      calls.map((call) => call.slice(0, 2)),
      [
        ["pr", "view"],
        ["api", "repos/nadav-alon/pilot/compare/main...abc123"],
      ],
    );
    assert.ok(calls[0]?.includes(PULL_REQUEST));
  });
});

describe("reading a pull request's mergeability once", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  /**
   * A `gh` that views the pull request as `mergeable` and answers the compare
   * API with `behindBy` commits behind — whatever else the pull request's
   * merge state says, which this reads no part of.
   */
  const viewing = (mergeable: string, behindBy = 0) =>
    [
      `if [ "$1" = api ]; then echo ${behindBy}; exit 0; fi`,
      `echo '{"mergeable":"${mergeable}","baseRefName":"main","headRefOid":"abc123","mergeStateStatus":"UNSTABLE"}'`,
    ].join("\n");

  it("reads a conflicting pull request", async (t) => {
    await recordingGh(t, viewing("CONFLICTING"));

    assert.equal(
      await githubRepoHost().readMergeStatus(PULL_REQUEST),
      "conflicting",
    );
  });

  it("reads a clean pull request", async (t) => {
    await recordingGh(t, viewing("MERGEABLE"));

    assert.equal(await githubRepoHost().readMergeStatus(PULL_REQUEST), "clean");
  });

  it("reads a pull request behind its base by its commits behind, though its merge state reads UNSTABLE", async (t) => {
    const gh = await recordingGh(t, viewing("MERGEABLE", 4));

    assert.equal(await githubRepoHost().readMergeStatus(PULL_REQUEST), "behind");
    assert.ok(
      (await gh.calls()).some((call) =>
        call.includes("repos/nadav-alon/pilot/compare/main...abc123"),
      ),
    );
  });

  it("does not read behind off a conflicting pull request", async (t) => {
    const gh = await recordingGh(t, viewing("CONFLICTING", 4));

    assert.equal(
      await githubRepoHost().readMergeStatus(PULL_REQUEST),
      "conflicting",
    );
    assert.equal((await gh.calls()).length, 1);
  });

  it("returns unknown as-is, with a single read and no retry", async (t) => {
    const gh = await recordingGh(t, viewing("UNKNOWN"));

    assert.equal(
      await githubRepoHost().readMergeStatus(PULL_REQUEST),
      "unknown",
    );
    assert.equal((await gh.calls()).length, 1);
  });

  it("asks about the pull request named by its own URL, never gh pr list", async (t) => {
    const gh = await recordingGh(t, viewing("MERGEABLE"));

    await githubRepoHost().readMergeStatus(PULL_REQUEST);

    const calls = await gh.calls();
    assert.deepEqual(
      calls.map((call) => call.slice(0, 2)),
      [
        ["pr", "view"],
        ["api", "repos/nadav-alon/pilot/compare/main...abc123"],
      ],
    );
    assert.ok(calls[0]?.includes(PULL_REQUEST));
  });
});

describe("reading whether a pull request's checks are pending", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  const echoing = (nodes: object[]) => `echo '${JSON.stringify(rollup(nodes))}'`;

  it("reads a failed legacy status context as settled, not pending", async (t) => {
    await recordingGh(t, echoing([{ context: "ci/legacy", state: "FAILURE" }, { context: "ci/other", state: "ERROR" }]));

    assert.equal(await githubRepoHost().readChecksPending(PULL_REQUEST, HEAD), false);
  });

  it("reads a pending legacy status context as pending beside a failed one", async (t) => {
    await recordingGh(t, echoing([{ context: "ci/legacy", state: "FAILURE" }, { context: "ci/slow", state: "PENDING" }]));

    assert.equal(await githubRepoHost().readChecksPending(PULL_REQUEST, HEAD), true);
  });

  it("reads a check run not yet completed as pending beside a completed failure", async (t) => {
    await recordingGh(
      t,
      echoing([
        { name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
        { name: "test", status: "IN_PROGRESS" },
      ]),
    );

    assert.equal(await githubRepoHost().readChecksPending(PULL_REQUEST, HEAD), true);
  });

  it("reads the rollup of the head it is given, and not a pull request view", async (t) => {
    const gh = await recordingGh(t, echoing([]));

    await githubRepoHost().readChecksPending(PULL_REQUEST, HEAD);

    const calls = await gh.calls();
    assert.ok(callWith(calls, "graphql")?.includes(`oid=${HEAD}`));
    assert.ok(!calls.some((call) => call[0] === "pr" && call[1] === "view"));
  });
});

describe("removing needs-rebase from a pull request", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  /** A `gh` that reports the pull request as carrying exactly `labels`. */
  const reportingLabels = (...labels: string[]) =>
    `if [ "$2" = view ]; then ${
      labels.length === 0
        ? "true"
        : `printf '%s\\n' ${labels.map((label) => `"${label}"`).join(" ")}`
    }; fi`;

  it("removes needs-rebase from a pull request that carries it", async (t) => {
    const gh = await recordingGh(
      t,
      reportingLabels(NEEDS_REBASE_LABEL, "enhancement"),
    );

    await githubRepoHost().removeNeedsRebaseLabel(PULL_REQUEST);

    assert.deepEqual(callWith(await gh.calls(), "--remove-label"), [
      "pr",
      "edit",
      PULL_REQUEST,
      "--remove-label",
      NEEDS_REBASE_LABEL,
    ]);
  });

  it("leaves a pull request carrying other labels but not this one as it was, without an error", async (t) => {
    const gh = await recordingGh(t, reportingLabels("enhancement"));

    await githubRepoHost().removeNeedsRebaseLabel(PULL_REQUEST);

    assert.equal(callWith(await gh.calls(), "--remove-label"), undefined);
  });

  it("leaves a pull request carrying no labels at all as it was, without an error", async (t) => {
    const gh = await recordingGh(t, reportingLabels());

    await githubRepoHost().removeNeedsRebaseLabel(PULL_REQUEST);

    assert.equal(callWith(await gh.calls(), "--remove-label"), undefined);
  });
});

describe("whether a pull request is open, merged or closed", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  it("reads an open pull request", async (t) => {
    await recordingGh(t, "echo OPEN");

    assert.equal(
      await githubRepoHost().pullRequestState(PULL_REQUEST),
      "open",
    );
  });

  it("reads a merged pull request", async (t) => {
    await recordingGh(t, "echo MERGED");

    assert.equal(
      await githubRepoHost().pullRequestState(PULL_REQUEST),
      "merged",
    );
  });

  it("reads a pull request closed without merging", async (t) => {
    await recordingGh(t, "echo CLOSED");

    assert.equal(
      await githubRepoHost().pullRequestState(PULL_REQUEST),
      "closed",
    );
  });

  it("asks gh pr view for the pull request's own state", async (t) => {
    const gh = await recordingGh(t, "echo OPEN");

    await githubRepoHost().pullRequestState(PULL_REQUEST);

    const calls = await gh.calls();
    assert.deepEqual(
      calls.map((call) => call.slice(0, 2)),
      [["pr", "view"]],
    );
    assert.ok(calls[0]?.includes(PULL_REQUEST));
  });

  it("throws, naming the pull request and the answer, when gh answers with neither OPEN, MERGED nor CLOSED", async (t) => {
    await recordingGh(t, "echo DRAFT");

    await assert.rejects(
      githubRepoHost().pullRequestState(PULL_REQUEST),
      /DRAFT/,
    );
  });
});

describe("listing a repo's open pull requests", () => {
  interface RawLabel {
    name: string;
  }

  function listing(
    entries: { url: string; body: string; labels?: RawLabel[] }[],
  ): string {
    return JSON.stringify(
      entries.map((entry) => ({ ...entry, labels: entry.labels ?? [] })),
    );
  }

  async function listedFrom(
    t: TestContext,
    entries: { url: string; body: string; labels?: RawLabel[] }[],
  ) {
    const gh = await recordingGh(t, `cat <<'JSON'\n${listing(entries)}\nJSON`);
    const pullRequests = await githubRepoHost().listOpenPullRequests(PILOT);
    return { gh, pullRequests };
  }

  const OPENED = "https://github.com/nadav-alon/pilot/pull/7";
  const OTHER = "https://github.com/nadav-alon/pilot/pull/8";

  it("lists a pull request's url, labels and closed ticket", async (t) => {
    const { pullRequests } = await listedFrom(t, [
      {
        url: OPENED,
        body: "Closes #12.",
        labels: [{ name: "enhancement" }],
      },
    ]);

    assert.deepEqual(pullRequests, [
      { url: OPENED, labels: ["enhancement"], closes: 12 },
    ]);
  });

  it("marks a pull request whose head is in another repo, and asks gh for isCrossRepository", async (t) => {
    const gh = await recordingGh(
      t,
      `echo '[{"url": "${OPENED}", "body": "", "labels": [], "isCrossRepository": true}, {"url": "${OTHER}", "body": "", "labels": [], "isCrossRepository": false}]'`,
    );

    const pullRequests = await githubRepoHost().listOpenPullRequests(PILOT);

    assert.deepEqual(pullRequests, [
      { url: OPENED, labels: [], crossRepository: true },
      { url: OTHER, labels: [] },
    ]);
    const [call] = await gh.calls();
    assert.match(valueOf(call, "--json") ?? "", /isCrossRepository/);
  });

  it("lists a pull request whose body names no closing keyword with no closed ticket, not dropped and not an error", async (t) => {
    const { pullRequests } = await listedFrom(t, [
      { url: OPENED, body: "Just some notes, no ticket here." },
    ]);

    assert.deepEqual(pullRequests, [{ url: OPENED, labels: [] }]);
  });

  it("lists every entry gh pr list --state open answers with, in order", async (t) => {
    const { pullRequests } = await listedFrom(t, [
      { url: OPENED, body: "Closes #12." },
      { url: OTHER, body: "Fixes #34." },
    ]);

    assert.deepEqual(
      pullRequests.map((pullRequest) => pullRequest.url),
      [OPENED, OTHER],
    );
  });

  it("asks for open pull requests of the repo it was given, capped at OPEN_PULL_REQUEST_LIMIT, draft or ready alike", async (t) => {
    const { gh } = await listedFrom(t, []);

    const [call] = await gh.calls();
    assert.deepEqual(call?.slice(0, 2), ["pr", "list"]);
    assert.equal(valueOf(call, "--repo"), PILOT);
    assert.equal(valueOf(call, "--state"), "open");
    assert.equal(valueOf(call, "--limit"), String(OPEN_PULL_REQUEST_LIMIT));
    assert.ok(
      !call?.includes("--draft"),
      "expected no --draft flag, so draft pull requests are listed too",
    );
  });

  it("throws naming the malformed entry when gh answers with something outside the declared shape", async (t) => {
    await recordingGh(t, `echo '[{"body": "Closes #12.", "labels": []}]'`);

    await assert.rejects(
      githubRepoHost().listOpenPullRequests(PILOT),
      /pull request 1.*"url" must be a string/,
    );
  });

  it("throws naming the malformed entry when a label's name is missing or not a string", async (t) => {
    await recordingGh(
      t,
      `echo '[{"url": "${OPENED}", "body": "Closes #12.", "labels": [{"id": 1}]}]'`,
    );

    await assert.rejects(
      githubRepoHost().listOpenPullRequests(PILOT),
      /pull request 1.*"labels\.name" must be a string/,
    );
  });
});

describe("finding the open pull request on a branch", () => {
  const OPENED = "https://github.com/nadav-alon/pilot/pull/7";

  it("answers the open pull request whose head is the branch, asking gh for that branch alone", async (t) => {
    const gh = await recordingGh(
      t,
      `echo '[{"url": "${OPENED}", "body": "", "labels": [{"name": "ready-for-human"}]}]'`,
    );

    const found = await githubRepoHost().openPullRequestOn(PILOT, toBranch("uniform-sync"));

    assert.deepEqual(found, { url: OPENED, labels: ["ready-for-human"] });
    const [call] = await gh.calls();
    assert.deepEqual(call?.slice(0, 2), ["pr", "list"]);
    assert.equal(valueOf(call, "--repo"), PILOT);
    assert.equal(valueOf(call, "--head"), "uniform-sync");
    assert.equal(valueOf(call, "--state"), "open");
  });

  it("answers undefined when no pull request is open on the branch", async (t) => {
    await recordingGh(t, "echo '[]'");

    assert.equal(await githubRepoHost().openPullRequestOn(PILOT, toBranch("uniform-sync")), undefined);
  });
});

describe("reading a pull request's files", () => {
  const OPENED = "https://github.com/nadav-alon/pilot/pull/7";

  /** A gh that answers each verb the read makes from what the test hands it. */
  function ghAnswering(
    files: { filename: string; status: string; content: string; previous?: string }[],
  ): string {
    const listed = files
      .map(({ filename, status, previous }) =>
        JSON.stringify({ filename, status, previous_filename: previous }),
      )
      .join("\n");
    const cases = files
      .map(({ filename, content }) => `  *"/contents/${filename}?ref=abc1234") printf '%s' '${content}' ;;`)
      .join("\n");
    return [
      `case "$1 $2" in`,
      `  "pr view") echo abc1234 ;;`,
      `  "api repos/nadav-alon/pilot/pulls/7/files") cat <<'JSON'`,
      listed,
      "JSON",
      "  ;;",
      `  *) case "$*" in`,
      cases,
      "  esac ;;",
      "esac",
    ].join("\n");
  }

  it("answers every changed file's path and its content at the head", async (t) => {
    await recordingGh(
      t,
      ghAnswering([
        { filename: "docs/agents/domain.md", status: "modified", content: "# domain" },
        { filename: "a/b.md", status: "added", content: "b" },
      ]),
    );

    const files = await githubRepoHost().readPullRequestFiles(pullRequestUrl(OPENED), "abc1234");

    assert.deepEqual(files, [
      { path: "docs/agents/domain.md", content: "# domain" },
      { path: "a/b.md", content: "b" },
    ]);
  });

  it("answers a deleted file with no content, without reading it", async (t) => {
    await recordingGh(t, ghAnswering([{ filename: "gone.md", status: "removed", content: "" }]));

    const files = await githubRepoHost().readPullRequestFiles(pullRequestUrl(OPENED), "abc1234");

    assert.deepEqual(files, [{ path: "gone.md" }]);
  });

  it("answers a renamed file at its new path, and the path it left as deleted", async (t) => {
    await recordingGh(
      t,
      ghAnswering([
        { filename: "docs/agents/domain.md", status: "renamed", content: "# domain", previous: "notes.md" },
      ]),
    );

    const files = await githubRepoHost().readPullRequestFiles(pullRequestUrl(OPENED), "abc1234");

    assert.deepEqual(files, [{ path: "notes.md" }, { path: "docs/agents/domain.md", content: "# domain" }]);
  });

  it("answers every changed path, and a renamed file's old path too, without reading any content", async (t) => {
    const gh = await recordingGh(
      t,
      ghAnswering([
        { filename: "a.md", status: "modified", content: "a" },
        { filename: "gone.md", status: "removed", content: "" },
        { filename: "new.md", status: "renamed", content: "n", previous: "old.md" },
      ]),
    );

    const paths = await githubRepoHost().readPullRequestPaths(pullRequestUrl(OPENED));

    assert.deepEqual(paths, ["a.md", "gone.md", "old.md", "new.md"]);
    assert.equal(JSON.stringify(await gh.calls()).includes("/contents/"), false);
  });

  it("answers the commit the pull request's branch points at", async (t) => {
    await recordingGh(t, ghAnswering([]));

    assert.equal(await githubRepoHost().readPullRequestHead(pullRequestUrl(OPENED)), "abc1234");
  });
});

describe("listing a repo's pull requests closing issues", () => {
  interface RawClosingIssue {
    number: number;
    repository: { name: string; owner: { login: string } };
  }

  const IN_PILOT = { name: "pilot", owner: { login: "nadav-alon" } };

  function closingIssue(number: number, repository = IN_PILOT): RawClosingIssue {
    return { number, repository };
  }

  function listing(
    entries: {
      number: number;
      state: string;
      headRefName: string;
      body?: string;
      closingIssuesReferences: RawClosingIssue[];
    }[],
  ): string {
    return JSON.stringify(entries);
  }

  async function listedFrom(
    t: TestContext,
    entries: {
      number: number;
      state: string;
      headRefName: string;
      body?: string;
      closingIssuesReferences: RawClosingIssue[];
    }[],
  ) {
    const gh = await recordingGh(t, `cat <<'JSON'\n${listing(entries)}\nJSON`);
    const pullRequests = await githubRepoHost().listPullRequestsClosingIssues(PILOT);
    return { gh, pullRequests };
  }

  it("lists a pull request's number, state, branch and the issues it closes", async (t) => {
    const { pullRequests } = await listedFrom(t, [
      {
        number: 50,
        state: "MERGED",
        headRefName: "41-part-one",
        body: "Closes #41\n\n📣 Announcement\nnone",
        closingIssuesReferences: [closingIssue(41)],
      },
    ]);

    assert.deepEqual(pullRequests, [
      {
        number: 50,
        state: "merged",
        branch: "41-part-one",
        body: "Closes #41\n\n📣 Announcement\nnone",
        closesIssues: [{ repo: PILOT, number: 41 }],
      },
    ]);
  });

  it("lists a pull request closing more than one issue", async (t) => {
    const { pullRequests } = await listedFrom(t, [
      {
        number: 50,
        state: "OPEN",
        headRefName: "combo",
        closingIssuesReferences: [closingIssue(41), closingIssue(42)],
      },
    ]);

    assert.deepEqual(pullRequests[0]?.closesIssues, [
      { repo: PILOT, number: 41 },
      { repo: PILOT, number: 42 },
    ]);
  });

  it("names the repo of an issue it closes in another repo", async (t) => {
    const { pullRequests } = await listedFrom(t, [
      {
        number: 50,
        state: "OPEN",
        headRefName: "cross-repo",
        closingIssuesReferences: [
          closingIssue(41, { name: "other", owner: { login: "nadav-alon" } }),
        ],
      },
    ]);

    assert.deepEqual(pullRequests[0]?.closesIssues, [
      { repo: repoSlug("nadav-alon/other"), number: 41 },
    ]);
  });

  it("lists a pull request closing no issue with an empty list, not dropped and not an error", async (t) => {
    const { pullRequests } = await listedFrom(t, [
      {
        number: 50,
        state: "CLOSED",
        headRefName: "stray",
        closingIssuesReferences: [],
      },
    ]);

    assert.deepEqual(pullRequests, [
      { number: 50, state: "closed", branch: "stray", body: "", closesIssues: [] },
    ]);
  });

  it("throws naming the answer when a closing issue's repository is malformed", async (t) => {
    await recordingGh(
      t,
      `echo '[{"number": 50, "state": "OPEN", "headRefName": "x", "closingIssuesReferences": [{"number": 41, "repository": {"name": "pilot"}}]}]'`,
    );

    await assert.rejects(
      githubRepoHost().listPullRequestsClosingIssues(PILOT),
      /"owner" must be an object/,
    );
  });

  it("asks for pull requests of any state, capped at CLOSING_PULL_REQUEST_LIMIT", async (t) => {
    const { gh } = await listedFrom(t, []);

    const [call] = await gh.calls();
    assert.deepEqual(call?.slice(0, 2), ["pr", "list"]);
    assert.equal(valueOf(call, "--repo"), PILOT);
    assert.equal(valueOf(call, "--state"), "all");
    assert.equal(valueOf(call, "--limit"), String(CLOSING_PULL_REQUEST_LIMIT));
  });

  it("throws naming the malformed entry when gh answers with something outside the declared shape", async (t) => {
    await recordingGh(t, `echo '[{"state": "OPEN"}]'`);

    await assert.rejects(
      githubRepoHost().listPullRequestsClosingIssues(PILOT),
      /pull request 1.*"number" must be a number/,
    );
  });

  it("throws naming the answer when a pull request's state is none of OPEN, MERGED or CLOSED", async (t) => {
    await recordingGh(
      t,
      `echo '[{"number": 50, "state": "DRAFT", "headRefName": "x", "closingIssuesReferences": []}]'`,
    );

    await assert.rejects(
      githubRepoHost().listPullRequestsClosingIssues(PILOT),
      /DRAFT/,
    );
  });

  it("throws naming the answer when a branch name git would not accept", async (t) => {
    await recordingGh(
      t,
      `echo '[{"number": 50, "state": "OPEN", "headRefName": "-bad", "closingIssuesReferences": []}]'`,
    );

    await assert.rejects(
      githubRepoHost().listPullRequestsClosingIssues(PILOT),
      /headRefName.*not a branch name/,
    );
  });
});

describe("reading a pull request's labels", () => {
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/7",
  );

  it("answers each label the pull request carries", async (t) => {
    await recordingGh(t, `if [ "$2" = view ]; then printf 'reviewed\\napply-review-retried\\n'; fi`);

    assert.deepEqual(await githubRepoHost().readPullRequestLabels(PULL_REQUEST), [
      "reviewed",
      "apply-review-retried",
    ]);
  });

  it("answers none for a pull request carrying none", async (t) => {
    await recordingGh(t, ":");

    assert.deepEqual(await githubRepoHost().readPullRequestLabels(PULL_REQUEST), []);
  });
});

describe("reading the checks of a head", () => {
  const PULL_REQUEST = pullRequestUrl("https://github.com/nadav-alon/pilot/pull/7");

  /** A `gh` that answers every call with `response`, the GraphQL reply for a commit's rollup. */
  function answering(t: TestContext, response: unknown) {
    return recordingGh(t, `echo '${JSON.stringify(response)}'`);
  }

  it("reads each failing check of the head it is given from that commit's own rollup", async (t) => {
    const gh = await answering(t, rollup([{ context: "ci/legacy", state: "FAILURE" }]));

    const failing = await githubRepoHost().readFailingChecks(PULL_REQUEST, HEAD);

    assert.deepEqual(failing.map((check) => check.name), ["ci/legacy"]);
    const calls = await gh.calls();
    assert.ok(callWith(calls, "graphql")?.includes(`oid=${HEAD}`));
    assert.ok(!calls.some((call) => call[0] === "pr" && call[1] === "view"));
  });

  it("re-runs the failed runs of a head none of whose runs was attempted twice", async (t) => {
    const gh = await answering(
      t,
      [
        { databaseId: 11, attempt: 1, conclusion: "failure" },
        { databaseId: 12, attempt: 1, conclusion: "success" },
      ] as unknown as object,
    );

    assert.equal(await githubRepoHost().rerunFailedRuns(PULL_REQUEST, HEAD), true);

    const calls = await gh.calls();
    assert.ok(callWith(calls, "list")?.includes(HEAD));
    const reruns = calls.filter((call) => call[0] === "run" && call[1] === "rerun");
    assert.equal(reruns.length, 1);
    assert.ok(reruns[0]?.includes("11") && reruns[0]?.includes("--failed"));
  });

  it("re-runs a timed-out run, and leaves a cancelled one alone", async (t) => {
    const gh = await answering(
      t,
      [
        { databaseId: 21, attempt: 1, conclusion: "timed_out" },
        { databaseId: 22, attempt: 1, conclusion: "cancelled" },
      ] as unknown as object,
    );

    assert.equal(await githubRepoHost().rerunFailedRuns(PULL_REQUEST, HEAD), true);

    const reruns = (await gh.calls()).filter((call) => call[0] === "run" && call[1] === "rerun");
    assert.equal(reruns.length, 1);
    assert.ok(reruns[0]?.includes("21"));
  });

  it("re-runs nothing, answering false, on a head with no failed runs", async (t) => {
    const gh = await answering(t, [{ databaseId: 11, attempt: 1, conclusion: "success" }] as unknown as object);

    assert.equal(await githubRepoHost().rerunFailedRuns(PULL_REQUEST, HEAD), false);

    assert.ok(!(await gh.calls()).some((call) => call[1] === "rerun"));
  });

  it("answers false, as for red checks, when gh fails to list or re-run", async (t) => {
    await recordingGh(t, "echo boom >&2; exit 1");

    assert.equal(await githubRepoHost().rerunFailedRuns(PULL_REQUEST, HEAD), false);
  });

  it("throws naming the malformed run when gh answers outside the declared shape", async (t) => {
    await answering(t, [{ attempt: 1, conclusion: "failure" }] as unknown as object);

    await assert.rejects(githubRepoHost().rerunFailedRuns(PULL_REQUEST, HEAD), /"databaseId" must be a number/);
  });

  it("re-runs nothing on a head that already had its one re-run", async (t) => {
    const gh = await answering(t, [{ databaseId: 11, attempt: 2, conclusion: "failure" }] as unknown as object);

    assert.equal(await githubRepoHost().rerunFailedRuns(PULL_REQUEST, HEAD), false);

    assert.ok(!(await gh.calls()).some((call) => call[1] === "rerun"));
  });

  it("asks for that commit by its own oid, with every variable a raw string", async (t) => {
    const gh = await answering(t, rollup([]));

    await githubRepoHost().readChecksStatus(PULL_REQUEST, HEAD);

    const call = callWith(await gh.calls(), "graphql");
    assert.ok(call?.includes(`oid=${HEAD}`));
    assert.ok(!call?.includes("-F"));
  });

  it("reads a failed check run red and a passing one green", async (t) => {
    await answering(
      t,
      rollup([{ __typename: "CheckRun", name: "ci", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "u" }]),
    );
    assert.equal(await githubRepoHost().readChecksStatus(PULL_REQUEST, HEAD), "red");
  });

  it("reads a failing status context red", async (t) => {
    await answering(t, rollup([{ __typename: "StatusContext", context: "ci", state: "FAILURE", targetUrl: "u" }]));
    assert.equal(await githubRepoHost().readChecksStatus(PULL_REQUEST, HEAD), "red");
  });

  it("reads an empty rollup as none, since CI has not created its check runs yet", async (t) => {
    await answering(t, rollup([]));
    assert.equal(await githubRepoHost().readChecksStatus(PULL_REQUEST, HEAD), "none");
  });

  it("reads a rollup of only passed checks as green", async (t) => {
    await answering(
      t,
      rollup([{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "u" }]),
    );
    assert.equal(await githubRepoHost().readChecksStatus(PULL_REQUEST, HEAD), "green");
  });

  it("reads a commit with no rollup as having no checks", async (t) => {
    await answering(t, { data: { repository: { object: { statusCheckRollup: null } } } });
    assert.equal(await githubRepoHost().readChecksStatus(PULL_REQUEST, HEAD), "none");
  });

  it("throws for a commit GitHub does not know, rather than reading it green", async (t) => {
    await answering(t, { data: { repository: { object: null } } });
    await assert.rejects(githubRepoHost().readChecksStatus(PULL_REQUEST, HEAD), /does not know commit/);
  });

  it("throws for more checks than one page holds, rather than reading the first page alone", async (t) => {
    await answering(t, rollup([], true));
    await assert.rejects(githubRepoHost().readChecksStatus(PULL_REQUEST, HEAD), /more checks than one page/);
  });
});

describe("ensuring a label", () => {
  it("creates it with its description in the named repo", async (t) => {
    const gh = await recordingGh(t, ":");

    await githubRepoHost().ensureLabel(PILOT, { name: "size:M", description: "Larger than S" });

    assert.deepEqual(callWith(await gh.calls(), "label", "create"), [
      "label",
      "create",
      "size:M",
      "--repo",
      PILOT,
      "--description",
      "Larger than S",
    ]);
  });

  it("resolves when the repo already has the label", async (t) => {
    await recordingGh(
      t,
      [
        `echo 'label with name "size:M" already exists' >&2`,
        `exit 1`,
      ].join("\n"),
    );

    await assert.doesNotReject(
      githubRepoHost().ensureLabel(PILOT, { name: "size:M", description: "Larger than S" }),
    );
  });

  it("rejects with gh's own error when creating the label is refused for any other reason", async (t) => {
    await recordingGh(
      t,
      [`echo 'HTTP 403: Resource not accessible' >&2`, `exit 1`].join("\n"),
    );

    await assert.rejects(
      githubRepoHost().ensureLabel(PILOT, { name: "size:M", description: "Larger than S" }),
      /HTTP 403/,
    );
  });
});

describe("listing a repo's failing workflows", () => {
  const RUN = "https://github.com/nadav-alon/pilot/actions/runs";
  const ID: Record<string, number> = { Deploy: 1, Test: 2, Lint: 3 };

  async function listedFrom(t: { after: (fn: () => void) => void }, runs: unknown[]) {
    const gh = await recordingGh(
      t,
      [
        `case "$1" in`,
        `  repo) echo main ;;`,
        `  run) cat <<'JSON'`,
        JSON.stringify(runs),
        `JSON`,
        `  ;;`,
        `esac`,
      ].join("\n"),
    );
    return { gh, failing: await githubRepoHost().listFailingWorkflows(PILOT) };
  }

  it("names a workflow whose latest default-branch run failed, with the run's url", async (t) => {
    const { failing } = await listedFrom(t, [
      { workflowName: "Deploy", workflowDatabaseId: ID["Deploy"], event: "push", conclusion: "failure", url: `${RUN}/3` },
    ]);

    assert.deepEqual(failing, [{ name: "Deploy", url: `${RUN}/3` }]);
  });

  it("reads runs from the default branch's name", async (t) => {
    const { gh } = await listedFrom(t, []);

    const run = callWith(await gh.calls(), "run", "list");
    assert.equal(valueOf(run, "--repo"), PILOT);
    assert.equal(valueOf(run, "--branch"), "main");
  });

  it("asks for each run's event and workflow id", async (t) => {
    const { gh } = await listedFrom(t, []);

    const run = callWith(await gh.calls(), "run", "list");
    assert.match(valueOf(run, "--json") ?? "", /workflowDatabaseId.*event|event.*workflowDatabaseId/);
  });

  it("ignores pull-request runs, which a fork's branch named like the default one would otherwise pass off as its own", async (t) => {
    const { failing } = await listedFrom(t, [
      { workflowName: "Deploy", workflowDatabaseId: 1, event: "pull_request", conclusion: "success", url: `${RUN}/4` },
      { workflowName: "Test", workflowDatabaseId: 2, event: "pull_request_target", conclusion: "failure", url: `${RUN}/3` },
      { workflowName: "Deploy", workflowDatabaseId: 1, event: "push", conclusion: "failure", url: `${RUN}/2` },
    ]);

    assert.deepEqual(failing, [{ name: "Deploy", url: `${RUN}/2` }]);
  });

  it("tells two workflow files sharing a display name apart", async (t) => {
    const { failing } = await listedFrom(t, [
      { workflowName: "CI", workflowDatabaseId: 10, event: "push", conclusion: "success", url: `${RUN}/4` },
      { workflowName: "CI", workflowDatabaseId: 11, event: "push", conclusion: "failure", url: `${RUN}/3` },
    ]);

    assert.deepEqual(failing, [{ name: "CI", url: `${RUN}/3` }]);
  });

  it("names only a `failure` conclusion, not a timed-out, startup-failed or gated run", async (t) => {
    const { failing } = await listedFrom(t, [
      { workflowName: "Deploy", workflowDatabaseId: 1, event: "push", conclusion: "timed_out", url: `${RUN}/3` },
      { workflowName: "Test", workflowDatabaseId: 2, event: "push", conclusion: "startup_failure", url: `${RUN}/2` },
      { workflowName: "Lint", workflowDatabaseId: 3, event: "push", conclusion: "action_required", url: `${RUN}/1` },
    ]);

    assert.deepEqual(failing, []);
  });

  it("does not name a workflow whose latest run succeeded after earlier failures", async (t) => {
    const { failing } = await listedFrom(t, [
      { workflowName: "Deploy", workflowDatabaseId: ID["Deploy"], event: "push", conclusion: "success", url: `${RUN}/3` },
      { workflowName: "Deploy", workflowDatabaseId: ID["Deploy"], event: "push", conclusion: "failure", url: `${RUN}/2` },
    ]);

    assert.deepEqual(failing, []);
  });

  it("judges a workflow by its latest run that has concluded, passing over one still running", async (t) => {
    const { failing } = await listedFrom(t, [
      { workflowName: "Deploy", workflowDatabaseId: ID["Deploy"], event: "push", conclusion: "", url: `${RUN}/4` },
      { workflowName: "Deploy", workflowDatabaseId: ID["Deploy"], event: "push", conclusion: "failure", url: `${RUN}/3` },
      { workflowName: "Deploy", workflowDatabaseId: ID["Deploy"], event: "push", conclusion: "failure", url: `${RUN}/2` },
    ]);

    assert.deepEqual(failing, [{ name: "Deploy", url: `${RUN}/3` }]);
  });

  it("names each failing workflow once, and not one that only cancelled", async (t) => {
    const { failing } = await listedFrom(t, [
      { workflowName: "Deploy", workflowDatabaseId: ID["Deploy"], event: "push", conclusion: "failure", url: `${RUN}/5` },
      { workflowName: "Test", workflowDatabaseId: ID["Test"], event: "push", conclusion: "failure", url: `${RUN}/4` },
      { workflowName: "Lint", workflowDatabaseId: ID["Lint"], event: "push", conclusion: "cancelled", url: `${RUN}/3` },
      { workflowName: "Deploy", workflowDatabaseId: ID["Deploy"], event: "push", conclusion: "failure", url: `${RUN}/2` },
    ]);

    assert.deepEqual(failing, [
      { name: "Deploy", url: `${RUN}/5` },
      { name: "Test", url: `${RUN}/4` },
    ]);
  });

  it("throws naming the run when gh answers outside the declared shape", async (t) => {
    await assert.rejects(listedFrom(t, [{ event: "push", conclusion: "failure" }]), /run 1.*"workflowName"/);
  });
});

describe("enabling Pages", () => {
  it("posts the workflow build type to the repo's pages", async (t) => {
    const gh = await recordingGh(t, ":");

    await githubRepoHost().enablePages(PILOT);

    assert.deepEqual(callWith(await gh.calls(), "api"), [
      "api",
      "-X",
      "POST",
      `repos/${PILOT}/pages`,
      "-f",
      "build_type=workflow",
    ]);
  });

  it("resolves when Pages is already enabled", async (t) => {
    await recordingGh(
      t,
      [`echo 'GitHub Pages is already enabled. (HTTP 409)' >&2`, `exit 1`].join("\n"),
    );

    await assert.doesNotReject(githubRepoHost().enablePages(PILOT));
  });

  it("rejects with gh's own error when it is refused for any other reason", async (t) => {
    await recordingGh(t, [`echo 'HTTP 403: forbidden' >&2`, `exit 1`].join("\n"));

    await assert.rejects(githubRepoHost().enablePages(PILOT), /HTTP 403/);
  });
});

describe("githubRepoHost.visibilityOf", () => {
  it("answers public for a repo the host says is not private", async (t) => {
    const gh = await recordingGh(t, "echo false");

    assert.equal(await githubRepoHost().visibilityOf(PILOT), "public");
    assert.deepEqual(callWith(await gh.calls(), "api"), ["api", `repos/${PILOT}`, "--jq", ".private"]);
  });

  it("answers private for a repo the host says is private", async (t) => {
    await recordingGh(t, "echo true");

    assert.equal(await githubRepoHost().visibilityOf(PILOT), "private");
  });

  it("rejects with gh's own error when it is refused", async (t) => {
    await recordingGh(t, [`echo 'HTTP 403: forbidden' >&2`, `exit 1`].join("\n"));

    await assert.rejects(githubRepoHost().visibilityOf(PILOT), /HTTP 403/);
  });
});

describe("githubRepoHost.readLatestRelease", () => {
  it("answers the latest release's tag", async (t) => {
    const gh = await recordingGh(t, "echo v0.5.1");

    assert.equal(await githubRepoHost().readLatestRelease(PILOT), "v0.5.1");
    assert.deepEqual(callWith(await gh.calls(), "api"), [
      "api",
      `repos/${PILOT}/releases/latest`,
      "--jq",
      ".tag_name",
    ]);
  });

  it("answers undefined for a repo with no release", async (t) => {
    await recordingGh(t, [`echo 'Not Found (HTTP 404)' >&2`, `exit 1`].join("\n"));

    assert.equal(await githubRepoHost().readLatestRelease(PILOT), undefined);
  });

  it("answers undefined for a latest tag that is not a release tag", async (t) => {
    await recordingGh(t, "echo nightly");

    assert.equal(await githubRepoHost().readLatestRelease(PILOT), undefined);
  });

  it("rejects with gh's own error when it is refused for any other reason", async (t) => {
    await recordingGh(t, [`echo 'HTTP 403: forbidden' >&2`, `exit 1`].join("\n"));

    await assert.rejects(githubRepoHost().readLatestRelease(PILOT), /HTTP 403/);
  });
});

describe("githubRepoHost.readFile", () => {
  it("answers the file's raw text from the repo's contents", async (t) => {
    const gh = await recordingGh(t, `echo '{"name":"pilot"}'`);

    assert.equal(await githubRepoHost().readFile(PILOT, "package.json"), '{"name":"pilot"}\n');
    assert.deepEqual(callWith(await gh.calls(), "api"), [
      "api",
      "-H",
      "Accept: application/vnd.github.raw+json",
      `repos/${PILOT}/contents/package.json`,
    ]);
  });

  it("answers undefined where there is no such file", async (t) => {
    await recordingGh(t, [`echo 'Not Found (HTTP 404)' >&2`, `exit 1`].join("\n"));

    assert.equal(await githubRepoHost().readFile(PILOT, "package.json"), undefined);
  });

  it("rejects with gh's own error when it is refused for any other reason", async (t) => {
    await recordingGh(t, [`echo 'HTTP 403: forbidden' >&2`, `exit 1`].join("\n"));

    await assert.rejects(githubRepoHost().readFile(PILOT, "package.json"), /HTTP 403/);
  });
});

describe("githubRepoHost.readFileAt", () => {
  const COMMIT = commitSha("1111111111111111111111111111111111111111");

  it("answers the file's raw text at the commit", async (t) => {
    const gh = await recordingGh(t, `echo '{"name":"pilot"}'`);

    assert.equal(await githubRepoHost().readFileAt(PILOT, "package.json", COMMIT), '{"name":"pilot"}\n');
    assert.deepEqual(callWith(await gh.calls(), "api"), [
      "api",
      "-H",
      "Accept: application/vnd.github.raw+json",
      `repos/${PILOT}/contents/package.json?ref=${COMMIT}`,
    ]);
  });

  it("answers undefined where the commit had no such file", async (t) => {
    await recordingGh(t, [`echo 'Not Found (HTTP 404)' >&2`, `exit 1`].join("\n"));

    assert.equal(await githubRepoHost().readFileAt(PILOT, "package.json", COMMIT), undefined);
  });
});

describe("githubRepoHost.hasNpmScript", () => {
  /** A `gh` that answers the package.json read with `stdout`. */
  const answering = (stdout: string) => `cat <<'JSON'\n${stdout}\nJSON`;

  it("is true when package.json's scripts name it", async (t) => {
    await recordingGh(t, answering('{"scripts":{"dev":"x","ux":"y"}}'));

    assert.equal(await githubRepoHost().hasNpmScript(PILOT, "ux"), true);
  });

  it("is false when scripts do not name it, or there are none", async (t) => {
    await recordingGh(t, answering('{"scripts":{"dev":"x"}}'));
    assert.equal(await githubRepoHost().hasNpmScript(PILOT, "ux"), false);

    await recordingGh(t, answering('{"name":"pilot"}'));
    assert.equal(await githubRepoHost().hasNpmScript(PILOT, "ux"), false);
  });

  it("is false when the default branch has no package.json", async (t) => {
    await recordingGh(t, "echo 'gh: Not Found (HTTP 404)' >&2\nexit 1");

    assert.equal(await githubRepoHost().hasNpmScript(PILOT, "ux"), false);
  });

  it("refuses a package.json that is not an object", async (t) => {
    await recordingGh(t, answering("null"));

    await assert.rejects(githubRepoHost().hasNpmScript(PILOT, "ux"));
  });

  it("refuses any other failure", async (t) => {
    await recordingGh(t, "echo 'gh: rate limited' >&2\nexit 1");

    await assert.rejects(githubRepoHost().hasNpmScript(PILOT, "ux"));
  });
});

describe("reading a repo's first commit", () => {
  const FIRST = "1111111111111111111111111111111111111111";
  const LATEST = "2222222222222222222222222222222222222222";

  it("reads the last page of a one-commit-a-page listing", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$*" in`,
        `  *page=9*) echo '[{"sha":"${FIRST}"}]' ;;`,
        `  *) printf 'HTTP/2.0 200 OK\\nLink: <https://api.github.com/repositories/1/commits?per_page=1&page=2>; rel="next", <https://api.github.com/repositories/1/commits?per_page=1&page=9>; rel="last"\\n\\n[{"sha":"${LATEST}"}]\\n' ;;`,
        `esac`,
      ].join("\n"),
    );

    assert.equal(await githubRepoHost().readFirstCommit(PILOT), FIRST);
    assert.equal((await gh.calls()).length, 2);
  });

  it("reads the only commit of a repo with a single page", async (t) => {
    await recordingGh(
      t,
      `printf 'HTTP/2.0 200 OK\\nContent-Type: application/json\\n\\n[{"sha":"${FIRST}"}]\\n'`,
    );

    assert.equal(await githubRepoHost().readFirstCommit(PILOT), FIRST);
  });
});

describe("reading a repo's default branch at an instant", () => {
  const AT = new Date("2026-11-01T10:00:00Z");

  it("asks for the newest commit until the instant", async (t) => {
    const gh = await recordingGh(t, `echo '[{"sha":"3333333333333333333333333333333333333333"}]'`);

    assert.equal(
      await githubRepoHost().readDefaultBranchCommitAt(PILOT, AT),
      "3333333333333333333333333333333333333333",
    );
    assert.deepEqual(await gh.calls(), [
      ["api", "repos/nadav-alon/pilot/commits?until=2026-11-01T10:00:00.000Z&per_page=1"],
    ]);
  });

  it("answers nothing where the branch had no commit by then", async (t) => {
    await recordingGh(t, `echo '[]'`);

    assert.equal(await githubRepoHost().readDefaultBranchCommitAt(PILOT, AT), undefined);
  });
});

describe("comparing a repo's default branch with a base", () => {
  const BASE = commitSha("1111111111111111111111111111111111111111");

  it("lists each changed file with its patch, and a file with none without one", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1" in`,
        `  repo) echo main ;;`,
        `  *) printf '%s\\n' '{"path":"a.tsx","patch":"@@ -1 +1 @@"}' '{"path":"b.css","patch":null}' ;;`,
        `esac`,
      ].join("\n"),
    );

    assert.deepEqual(await githubRepoHost().compareFilesSince(PILOT, BASE), {
      files: [{ path: "a.tsx", patch: "@@ -1 +1 @@" }, { path: "b.css" }],
      cutOff: false,
    });
    assert.ok((await gh.calls()).some((call) => call[1]?.startsWith(`repos/nadav-alon/pilot/compare/${BASE}...main`)));
  });

  it("carries a file's additions and deletions apart", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1" in`,
        `  repo) echo main ;;`,
        `  *) printf '%s\\n' '{"path":"a.tsx","changes":5,"additions":3,"deletions":2}' ;;`,
        `esac`,
      ].join("\n"),
    );

    assert.deepEqual((await githubRepoHost().compareFilesSince(PILOT, BASE)).files, [
      { path: "a.tsx", changes: 5, additions: 3, deletions: 2 },
    ]);
  });

  it("reads the first page only and so never iterates a page without files", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `if [ "$1" = repo ]; then echo main; exit 0; fi`,
        `printf '%s\\n' '{"path":"a.tsx","patch":"x"}'`,
      ].join("\n"),
    );

    await githubRepoHost().compareFilesSince(PILOT, BASE);

    const compare = (await gh.calls()).find((call) => call[1]?.includes("/compare/"));
    assert.ok(compare !== undefined && !compare.includes("--paginate"));
    assert.ok(compare.some((arg) => arg.includes(".files[]?")));
  });

  it("says a comparison listing 300 files was cut off", async (t) => {
    await recordingGh(
      t,
      [
        `if [ "$1" = repo ]; then echo main; exit 0; fi`,
        `for i in $(seq 1 300); do echo "{\\"path\\":\\"f$i.tsx\\",\\"patch\\":\\"x\\"}"; done`,
      ].join("\n"),
    );

    assert.equal((await githubRepoHost().compareFilesSince(PILOT, BASE)).cutOff, true);
  });
});
