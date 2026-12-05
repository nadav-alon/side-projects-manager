import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";

import { callWith, recordingGh, valueOf } from "../testing/index.ts";

const run = promisify(execFile);

/** The script `.github/workflows/review.yml`'s main step runs. */
const SCRIPT = path.join(
  import.meta.dirname,
  "..",
  "..",
  ".github",
  "workflows",
  "scripts",
  "review.sh",
);

const REPO = "nadav-alon/pilot";

/** Runs the script the way `review.yml` does, against whichever `gh` a test put on `PATH`. */
async function runReviewScript(env: Record<string, string>): Promise<void> {
  const runnerTemp = await mkdtemp(path.join(tmpdir(), "review-runner-temp-"));
  await run("bash", [SCRIPT], {
    env: {
      ...process.env,
      RUNNER_TEMP: runnerTemp,
      GH_TOKEN: "test-token",
      REPO,
      ISSUE_NUMBER: "7",
      IS_PULL_REQUEST: "true",
      COMMENT_ID: "777",
      COMMENT_BODY: "/review",
      ...env,
    },
  });
}

/** Whether no call was `gh issue create`; `gh label create` runs on the way and doesn't count. */
function noIssueCreated(calls: string[][]): boolean {
  return calls.every((c) => !(c.includes("issue") && c.includes("create")));
}

/** A `gh` answering the calls the script makes: the pull request it reads, no review ticket open yet, the new one created at issue 100. */
function fakeGh(
  pullRequest: { state: string; isDraft: boolean; body: string },
  openIssues: unknown[] = [],
  refused: { link?: boolean; edit?: boolean } = {},
): string {
  return [
    `case "$1" in`,
    `  pr) cat <<'JSON'`,
    JSON.stringify({
      number: 7,
      url: `https://github.com/${REPO}/pull/7`,
      ...pullRequest,
    }),
    `JSON`,
    `    ;;`,
    `  issue)`,
    `    case "$2" in`,
    `      list) echo '${JSON.stringify(openIssues)}' ;;`,
    `      edit) ${refused.edit ? `echo 'edit refused' >&2; exit 1` : "exit 0"} ;;`,
    `      create) printf 'Creating issue in ${REPO}\\n%s\\n' 'https://github.com/${REPO}/issues/100' ;;`,
    `    esac`,
    `    ;;`,
    `  label) exit 0 ;;`,
    `  api)`,
    `    case "$*" in`,
    `      *"--jq .id"*) echo '"gid-1"' ;;`,
    ...(refused.link
      ? [`      *sub_issues*) echo 'link refused' >&2; exit 1 ;;`]
      : []),
    `    esac`,
    `    ;;`,
    `esac`,
  ].join("\n");
}

describe("review.sh", () => {
  it("opens a review ticket, a sub-issue of the one the draft pull request closes", async (t: TestContext) => {
    const gh = await recordingGh(
      t,
      fakeGh({ state: "OPEN", isDraft: true, body: "Closes #42" }),
    );

    await runReviewScript({});

    const calls = await gh.calls();
    const created = callWith(calls, "issue", "create");
    assert.equal(
      valueOf(created, "--title"),
      "Review the draft pull request for #42",
    );
    assert.equal(
      valueOf(created, "--body"),
      `Review https://github.com/${REPO}/pull/7, the draft pull request opened for #42.`,
    );
    assert.equal(valueOf(created, "--label"), "ready-for-agent");
    callWith(calls, "api", `repos/${REPO}/issues/42/sub_issues`);
    const replied = callWith(calls, "api", `repos/${REPO}/issues/7/comments`);
    assert.equal(
      valueOf(replied, "-f"),
      `body=Opened https://github.com/${REPO}/issues/100 to review.`,
    );
  });

  it("replies with the reason, and opens no ticket, when the body names no closing ticket", async (t: TestContext) => {
    const gh = await recordingGh(
      t,
      fakeGh({ state: "OPEN", isDraft: true, body: "No ticket here." }),
    );

    await runReviewScript({});

    const calls = await gh.calls();
    assert.equal(noIssueCreated(calls), true);
    const replied = callWith(calls, "api", `repos/${REPO}/issues/7/comments`);
    assert.match(valueOf(replied, "-f") ?? "", /names no Closes\/Fixes\/Resolves #N/);
  });

  it("opens no ticket for a pull request that is ready", async (t: TestContext) => {
    const gh = await recordingGh(
      t,
      fakeGh({ state: "OPEN", isDraft: false, body: "Closes #42" }),
    );

    await runReviewScript({});

    const calls = await gh.calls();
    assert.equal(noIssueCreated(calls), true);
    const replied = callWith(calls, "api", `repos/${REPO}/issues/7/comments`);
    assert.match(valueOf(replied, "-f") ?? "", /not a draft/);
  });

  it("points at the open review ticket instead of opening a second", async (t: TestContext) => {
    const gh = await recordingGh(
      t,
      fakeGh({ state: "OPEN", isDraft: true, body: "Closes #42" }, [
        {
          number: 55,
          body: `Review https://github.com/${REPO}/pull/7, the draft pull request opened for #42.`,
        },
      ]),
    );

    await runReviewScript({});

    const calls = await gh.calls();
    assert.equal(noIssueCreated(calls), true);
    const replied = callWith(calls, "api", `repos/${REPO}/issues/7/comments`);
    assert.equal(
      valueOf(replied, "-f"),
      "body=There is already an open review ticket for this: #55.",
    );
  });

  it("opens no ticket for a pull request that is closed", async (t: TestContext) => {
    const gh = await recordingGh(
      t,
      fakeGh({ state: "CLOSED", isDraft: true, body: "Closes #42" }),
    );

    await runReviewScript({});

    const calls = await gh.calls();
    assert.equal(noIssueCreated(calls), true);
    const replied = callWith(calls, "api", `repos/${REPO}/issues/7/comments`);
    assert.match(valueOf(replied, "-f") ?? "", /not open \(state: CLOSED\)/);
  });

  it("falls back to Part of #N in the body when the sub-issue link is refused", async (t: TestContext) => {
    const gh = await recordingGh(
      t,
      fakeGh({ state: "OPEN", isDraft: true, body: "Closes #42" }, [], {
        link: true,
      }),
    );

    await runReviewScript({});

    const calls = await gh.calls();
    const edited = callWith(calls, "issue", "edit");
    assert.match(valueOf(edited, "--body") ?? "", /^Part of #42\.\n\nReview /);
    const replied = callWith(calls, "api", `repos/${REPO}/issues/7/comments`);
    const reply = valueOf(replied, "-f") ?? "";
    assert.match(reply, /isn't linked as a sub-issue of #42 \(link refused\)/);
    assert.match(reply, /body opens with `Part of #42\.` instead/);
  });

  it("asks for a hand link when both the sub-issue link and the body edit are refused", async (t: TestContext) => {
    const gh = await recordingGh(
      t,
      fakeGh({ state: "OPEN", isDraft: true, body: "Closes #42" }, [], {
        link: true,
        edit: true,
      }),
    );

    await runReviewScript({});

    const calls = await gh.calls();
    const replied = callWith(calls, "api", `repos/${REPO}/issues/7/comments`);
    const reply = valueOf(replied, "-f") ?? "";
    assert.match(reply, /isn't linked to #42 at all/);
    assert.match(reply, /\(link refused\)/);
    assert.match(reply, /\(edit refused\)/);
    assert.match(reply, /Link it by hand/);
  });

  it("does nothing for a comment that is not exactly /review", async (t: TestContext) => {
    const gh = await recordingGh(
      t,
      fakeGh({ state: "OPEN", isDraft: true, body: "Closes #42" }),
    );

    await runReviewScript({ COMMENT_BODY: "/apply-review" });

    assert.deepEqual(await gh.calls(), []);
  });
});
