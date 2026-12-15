import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";

import { ghIssueTracker, reviewBody } from "./gh-issue-tracker.ts";
import {
  ENHANCEMENT_LABEL,
  NEEDS_TRIAGE_LABEL,
  READY_DISCOVERY_LABEL,
  READY_FOR_AGENT_LABEL,
  ANNOUNCEMENT_MARKER,
  READY_FOR_HUMAN_LABEL,
  SIZE_S_LABEL,
  TURBOABLE_LABEL,
  UX_SCRIPT_TICKET_TITLE,
  isSpecReviewTicket,
  isSupertask,
  login,
  issueNumber,
  modelName,
  pullRequestUrl,
  repoSlug,
  type ApplyReviewTicket,
  type RebaseTicket,
  type ReviewTicket,
  type RunSpan,
  type Ticket,
} from "../ports/index.ts";
import { callWith, recordingGh, tempHome, valueOf } from "../testing/index.ts";

// A public repo the developer doesn't own, guaranteed to carry no
// ready-for-agent issues. Verifies an empty backlog is not an error. Also
// referenced from `morning-run.test.ts`, for the same reason. Read live: it
// is static and outside the developer's own control, so it cannot drift the
// way an actively worked repo does.
const EMPTY = repoSlug("octocat/Hello-World");

describe("ghIssueTracker.listOpenIssues — live smoke test", () => {
  it("finds nothing eligible in a project with no ready-for-agent issues, without an error", async () => {
    const { issues } = await ghIssueTracker().listOpenIssues(EMPTY);

    assert.deepEqual(
      issues.filter((issue) => issue.eligible),
      [],
    );
  });
});

/**
 * Publishing the invocation's summary. Unlike the read path above, this one
 * writes: a real call would leave a real issue behind on every test run,
 * and in the manager's own repo rather than a fixture's. So `gh` is a
 * recording script on PATH, and what this adapter owes the developer — one
 * issue, with the title and body it was given, named to no `--repo` at all —
 * is asserted from the arguments it was called with.
 */
const SUMMARY_URL =
  "https://github.com/nadav-alon/side-projects-manager/issues/1";

describe("ghIssueTracker.publishSummary", () => {
  it("creates one issue, naming no repo of its own, and answers with its address", async (t) => {
    const gh = await recordingGh(t, `echo ${SUMMARY_URL}`);

    const url = await ghIssueTracker().publishSummary(
      "Morning loop summary — 2026-01-01",
      "Nothing to do.",
    );

    assert.equal(url, SUMMARY_URL);
    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create, "the summary should be created with `gh issue create`");
    assert.equal(valueOf(create, "--title"), "Morning loop summary — 2026-01-01");
    assert.equal(valueOf(create, "--body"), "Nothing to do.");
    // No `--repo`: the tracker's other writes all name one, explicitly,
    // because they land in a project. This is the one write that always
    // lands in the tracker's own, and `gh` resolves that from the checkout
    // it is run in when nothing overrides it.
    assert.equal(valueOf(create, "--repo"), undefined);
  });

  it("creates the issue in the manager home, whatever the working directory", async (t) => {
    const home = await tempHome("manager-home");
    const recorded = path.join(await tempHome("gh-cwd"), "cwd");
    await recordingGh(t, `pwd -P > ${recorded}\necho ${SUMMARY_URL}`);

    await ghIssueTracker(home).publishSummary(
      "Morning loop summary — 2026-01-01",
      "Nothing to do.",
    );

    // The whole of the fix: `gh` resolves the repo from where it runs, and
    // where it runs is the manager's own checkout rather than wherever the
    // trigger happened to start. Cron starts it in the developer's home
    // directory, which is no repository at all — an invocation that worked
    // would then lose its summary to `gh` refusing to create an issue.
    assert.equal(
      (await readFile(recorded, "utf8")).trim(),
      await realpath(home),
    );
  });

  it("fails naming what gh answered, when it is not an issue URL", async (t) => {
    await recordingGh(t, "echo not-a-url");

    await assert.rejects(
      ghIssueTracker().publishSummary(
        "Morning loop summary — 2026-01-01",
        "Nothing to do.",
      ),
      /expected the new issue's URL, got: not-a-url/,
    );
  });

  it("reads the URL off stdout even when gh prints something ahead of it", async (t) => {
    await recordingGh(
      t,
      `echo "Creating issue in nadav-alon/side-projects-manager"\necho ${SUMMARY_URL}`,
    );

    const url = await ghIssueTracker().publishSummary(
      "Morning loop summary — 2026-01-01",
      "Nothing to do.",
    );

    // A banner ahead of the URL must not turn an issue that was created into
    // one this reports as failed to publish.
    assert.equal(url, SUMMARY_URL);
  });
});

/**
 * Opening the review a draft pull request is handed over as.
 *
 * Unlike the read path above, this one writes: run against the real tracker it
 * would leave an issue behind on every test run. So `gh` is a recording script
 * on PATH, and what this adapter owes the developer — an eligible sub-issue
 * naming the pull request, and a ticket it never touched — is asserted from
 * the arguments it was called with.
 */
describe("ghIssueTracker.createReviewTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  const TICKET: Ticket = {
    repo: PILOT,
    number: issueNumber(7),
    title: "Add the thing",
  };

  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/12",
  );
  const REVIEW_URL = "https://github.com/nadav-alon/pilot/issues/42";
  /** The review's database id, which is what the sub-issues endpoint takes. */
  const REVIEW_ID = "2159872455";

  /** A tracker where creating, reading back and linking all succeed. */
  const WORKING = [
    `case "$1 $2" in`,
    `  "issue create") echo ${REVIEW_URL} ;;`,
    `  "api repos/nadav-alon/pilot/issues/42") echo ${REVIEW_ID} ;;`,
    `  *) : ;;`,
    `esac`,
  ].join("\n");

  it("creates it in the project's own repo, carrying ready-for-agent", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST);

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create, "the review should be created with `gh issue create`");
    assert.equal(valueOf(create, "--repo"), PILOT);
    assert.equal(valueOf(create, "--label"), READY_FOR_AGENT_LABEL);
  });

  it("never opens the review carrying turboable", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST);

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create);
    assert.ok(!create.includes(TURBOABLE_LABEL));
  });

  it("creates the ready-for-agent label first, since a project may have none", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST);

    // `gh issue create --label` fails outright against a label that does not
    // exist, and `gh issue list --label` does not, so a project can reach here
    // without one — after the pull request is already open.
    const calls = await gh.calls();
    const label = callWith(calls, "label", "create");
    assert.ok(label, "the label should be created");
    assert.ok(label.includes(READY_FOR_AGENT_LABEL));
    assert.equal(valueOf(label, "--repo"), PILOT);
    const create = callWith(calls, "issue", "create");
    assert.ok(create);
    assert.ok(
      calls.indexOf(label) < calls.indexOf(create),
      "the label should exist before the review that carries it",
    );
  });

  it("opens the review even where the label is already there", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "label create") echo "label already exists" >&2; exit 1 ;;`,
        `  "issue create") echo ${REVIEW_URL} ;;`,
        `  "api repos/nadav-alon/pilot/issues/42") echo ${REVIEW_ID} ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    // Every project the developer triages by hand answers that way, which is
    // to say: the label exists, which is all this asked for.
    const review = await ghIssueTracker().createReviewTicket(
      TICKET,
      PULL_REQUEST,
    );

    assert.equal(review.number, 42);
  });

  it("names the pull request to review, and the ticket that earned it", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST);

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create);
    assert.match(valueOf(create, "--title") ?? "", /#7/);

    // The URL, which is the one thing a reviewing run cannot work out for
    // itself, and the ticket that earned the review.
    const body = valueOf(create, "--body") ?? "";
    assert.match(body, /pull\/12/);
    assert.match(body, /#7/);
  });

  it("answers with the review it opened", async (t) => {
    await recordingGh(t, WORKING);

    const review = await ghIssueTracker().createReviewTicket(
      TICKET,
      PULL_REQUEST,
    );

    assert.equal(review.repo, PILOT);
    assert.equal(review.number, 42);
    assert.match(review.title, /#7/);
  });

  it("hangs it off the ticket with the tracker's own sub-issue relationship", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST);

    const link = callWith(await gh.calls(), "api", "--method", "POST");
    assert.ok(link, "the review should be linked as a sub-issue");
    // The parent's endpoint, and the child's database id rather than its
    // number, which is what that endpoint actually takes.
    assert.ok(link.includes("repos/nadav-alon/pilot/issues/7/sub_issues"));
    assert.equal(valueOf(link, "-F"), `sub_issue_id=${REVIEW_ID}`);
  });

  it("falls back to a parent reference in its body where sub-issues are unavailable", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${REVIEW_URL} ;;`,
        `  "api repos/nadav-alon/pilot/issues/42") echo ${REVIEW_ID} ;;`,
        `  "api --method") echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    const review = await ghIssueTracker().createReviewTicket(
      TICKET,
      PULL_REQUEST,
    );

    const edit = callWith(await gh.calls(), "issue", "edit");
    assert.ok(edit, "the review's body should carry the reference instead");
    assert.equal(valueOf(edit, "--repo"), PILOT);
    assert.ok(edit.includes("42"));
    // The reference is added to the body, not substituted for it: the review
    // still has to say what it is asking for.
    const body = valueOf(edit, "--body") ?? "";
    assert.match(body, /^Part of #7\./);
    assert.match(body, /pull\/12/);
    // Still the review it opened: the relationship is written differently, not
    // the ticket.
    assert.equal(review.number, 42);
  });

  it("does not guess at an issue id the tracker did not give it", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${REVIEW_URL} ;;`,
        // An id lookup that succeeds and answers with nothing, which is what a
        // `--jq` selecting a field that isn't there comes to.
        `  "api repos/nadav-alon/pilot/issues/42") echo "" ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    await assert.rejects(
      ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST),
      /"id" was not an issue id: ""/,
    );

    // Nothing is POSTed on a blank answer rather than whatever `Number("")`
    // comes to, and nothing is written into a body either: an answer the
    // tracker mangled is not a tracker that has no sub-issues.
    const calls = await gh.calls();
    assert.equal(callWith(calls, "api", "--method", "POST"), undefined);
    assert.equal(callWith(calls, "issue", "edit"), undefined);
  });

  it("refuses rather than downgrade the link when the tracker will not answer", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${REVIEW_URL} ;;`,
        `  "api repos/nadav-alon/pilot/issues/42") echo ${REVIEW_ID} ;;`,
        // A tracker that has sub-issues and would not be asked: a token
        // without the scope, a rate limit, a proxy in the way.
        `  "api --method") echo "gh: Forbidden (HTTP 403)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    await assert.rejects(
      ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST),
      /HTTP 403/,
    );

    // The body reference is for a tracker that cannot do sub-issues at all.
    // Written here it would permanently downgrade a relationship that was one
    // retry away, and say nothing about the refusal.
    assert.equal(callWith(await gh.calls(), "issue", "edit"), undefined);
  });

  it("never edits or closes the ticket it reviews", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${REVIEW_URL} ;;`,
        `  "api repos/nadav-alon/pilot/issues/42") echo ${REVIEW_ID} ;;`,
        `  "api --method") echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    // The fallback path, which is the one that writes to an issue body: even
    // there, the issue written to is the review and never its parent.
    await ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST);

    const calls = await gh.calls();
    assert.equal(callWith(calls, "issue", "close"), undefined);
    assert.equal(callWith(calls, "issue", "edit", "7"), undefined);
    assert.equal(callWith(calls, "issue", "comment"), undefined);
  });

  it("says so when the tracker answers with something other than the new issue", async (t) => {
    await recordingGh(t, `echo "Creating issue in nadav-alon/pilot"`);

    // Linking is by number, so a number that was never read is not a number
    // to guess at: better to stop than to hang the review off the wrong issue.
    await assert.rejects(
      ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST),
      /expected the new issue's URL/,
    );
  });

  it("rejects a new issue's URL naming a number that is not a positive integer, loudly", async (t) => {
    await recordingGh(
      t,
      `echo https://github.com/nadav-alon/pilot/issues/0`,
    );

    await assert.rejects(
      ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST),
      /named a number that is not a positive integer/,
    );
  });

  it("says so when linking fails after the review was opened", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${REVIEW_URL} ;;`,
        `  *) echo "denied" >&2; exit 1 ;;`,
        `esac`,
      ].join("\n"),
    );

    // The morning's work is not lost — the review is open and eligible — but
    // it is floating free of its parent, and only this error says so. It names
    // the pull request too: the morning pushed a branch and opened one, and
    // this is the only place the developer is told where they are.
    await assert.rejects(
      ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST),
      /Opened #42 in nadav-alon\/pilot .* could not link it to #7/s,
    );
    await assert.rejects(
      ghIssueTracker().createReviewTicket(TICKET, PULL_REQUEST),
      new RegExp(PULL_REQUEST),
    );
  });
});

/**
 * The one write path the failure policy rests on. Checked against the
 * arguments `gh` is handed, since a real hand-back would comment on and
 * relabel a real ticket every time the suite ran.
 */
describe("ghIssueTracker.handBack", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  const TICKET: Ticket = {
    repo: PILOT,
    number: issueNumber(7),
    title: "Add the thing",
  };

  const COMMENT = "The morning loop ran this ticket and the agent gave up.\n\nWhy it stopped: red tests";

  /** A tracker where every call succeeds, on a ticket that is open. */
  const WORKING = [
    `case "$1 $2" in`,
    `  "issue view") echo "OPEN" ;;`,
    `  *) : ;;`,
    `esac`,
  ].join("\n");

  it("comments on the ticket, in its own repo, saying what it was given", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().handBack(TICKET, COMMENT);

    const comment = callWith(await gh.calls(), "issue", "comment");
    assert.ok(comment, "the ticket should be commented on");
    assert.ok(comment.includes("7"));
    assert.equal(valueOf(comment, "--repo"), PILOT);
    // Whole, not its first line: the comment is several paragraphs.
    assert.equal(valueOf(comment, "--body"), COMMENT);
  });

  it("takes ready-for-agent off, so tomorrow cannot select it", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().handBack(TICKET, COMMENT);

    const removed = callWith(await gh.calls(), "--remove-label");
    assert.ok(removed, "ready-for-agent should be removed");
    assert.equal(valueOf(removed, "--remove-label"), READY_FOR_AGENT_LABEL);
    assert.equal(valueOf(removed, "--repo"), PILOT);
  });

  it("puts ready-for-human on, creating the label first since nothing else does", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().handBack(TICKET, COMMENT);

    const calls = await gh.calls();
    const label = callWith(calls, "label", "create", READY_FOR_HUMAN_LABEL);
    const added = callWith(calls, "--add-label");
    assert.ok(label, "ready-for-human should be created");
    assert.equal(valueOf(label, "--repo"), PILOT);
    assert.ok(added, "ready-for-human should be added");
    assert.equal(valueOf(added, "--add-label"), READY_FOR_HUMAN_LABEL);
    assert.ok(
      calls.indexOf(label) < calls.indexOf(added),
      "the label should exist before it is added",
    );
  });

  it("comments, then unqueues, then relabels — the order they degrade best in", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().handBack(TICKET, COMMENT);

    const calls = await gh.calls();
    const order = [
      callWith(calls, "issue", "comment"),
      callWith(calls, "--remove-label"),
      callWith(calls, "--add-label"),
    ].map((call) => (call === undefined ? -1 : calls.indexOf(call)));
    assert.ok(order.every((at) => at !== -1), "all three calls should happen");
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
  });

  /** A tracker whose ticket is open and carries `labels`. */
  const CARRYING = (labels: string[], extra: string[] = []) =>
    [
      `case "$*" in`,
      `  *"--json state"*) echo "OPEN" ;;`,
      `  *"--json labels"*) printf '%s\\n' ${labels.map((l) => `"${l}"`).join(" ")} ;;`,
      ...extra,
      `  *) : ;;`,
      `esac`,
    ].join("\n");

  it("takes the grants the ticket carries off, after relabelling it", async (t) => {
    const gh = await recordingGh(t, CARRYING(["turboable", "live-write", "bug"]));

    await ghIssueTracker().handBack(TICKET, COMMENT);

    const calls = await gh.calls();
    const removed = calls.filter((call) => call.includes("--remove-label"));
    assert.deepEqual(
      removed.map((call) => valueOf(call, "--remove-label")),
      [READY_FOR_AGENT_LABEL, "turboable,live-write"],
    );
    const added = callWith(calls, "--add-label");
    assert.ok(added);
    assert.ok(
      calls.indexOf(removed[1]!) > calls.indexOf(added),
      "grants should come off after the relabel",
    );
  });

  it("leaves alone a grant the ticket does not carry", async (t) => {
    const gh = await recordingGh(t, CARRYING(["live-write"]));

    await ghIssueTracker().handBack(TICKET, COMMENT);

    const removed = (await gh.calls())
      .filter((call) => call.includes("--remove-label"))
      .map((call) => valueOf(call, "--remove-label"));
    assert.deepEqual(removed, [READY_FOR_AGENT_LABEL, "live-write"]);
  });

  it("removes no grant from a ticket that carries none", async (t) => {
    const gh = await recordingGh(t, CARRYING(["bug"]));

    await ghIssueTracker().handBack(TICKET, COMMENT);

    const removed = (await gh.calls()).filter((call) => call.includes("--remove-label"));
    assert.equal(removed.length, 1);
  });

  it("still counts as handed back when the grants cannot be removed", async (t) => {
    await recordingGh(
      t,
      CARRYING(["turboable"], [`  *"--remove-label turboable"*) echo "label not found" >&2; exit 1 ;;`]),
    );

    assert.equal(await ghIssueTracker().handBack(TICKET, COMMENT), "handed-back");
  });

  it("relabels a ticket in a project that already has the label", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue view") echo "OPEN" ;;`,
        `  "label create") echo "label already exists" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    await ghIssueTracker().handBack(TICKET, COMMENT);

    assert.ok(callWith(await gh.calls(), "--add-label"));
  });

  it("still counts as handed back when only ready-for-human is refused", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$*" in`,
        `  "issue view "*) echo "OPEN" ;;`,
        `  *--add-label*) echo "could not add label" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );
    t.mock.method(console, "warn", () => undefined);

    // Commented on and out of the queue is the guarantee. Throwing here would
    // have the loop tell the developer to put ready-for-agent back on.
    await ghIssueTracker().handBack(TICKET, COMMENT);

    const calls = await gh.calls();
    assert.ok(callWith(calls, "issue", "comment"));
    assert.ok(callWith(calls, "--remove-label"));
  });

  it("fails the hand-back when the ticket cannot be taken out of the queue", async (t) => {
    await recordingGh(
      t,
      [
        `case "$*" in`,
        `  "issue view "*) echo "OPEN" ;;`,
        `  *--remove-label*) echo "HTTP 403" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    // Still eligible, so still due to come round: the one outcome the caller
    // has to hear about, because the developer has to relabel it by hand.
    await assert.rejects(ghIssueTracker().handBack(TICKET, COMMENT));
  });

  it("leaves a closed ticket alone: no comment, no label touched", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue view") echo "CLOSED" ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    const outcome = await ghIssueTracker().handBack(TICKET, COMMENT);

    assert.equal(outcome, "already-closed");
    const calls = await gh.calls();
    assert.equal(callWith(calls, "issue", "comment"), undefined);
    assert.equal(callWith(calls, "--remove-label"), undefined);
    assert.equal(callWith(calls, "--add-label"), undefined);
  });

  it("hands an open ticket back even when the state read itself fails", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue view") echo "rate limited" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    // The read failed, not the ticket's own state: proceeding as open keeps
    // this check from adding a new way to refuse an open ticket's hand-back.
    const outcome = await ghIssueTracker().handBack(TICKET, COMMENT);

    assert.equal(outcome, "handed-back");
    const calls = await gh.calls();
    assert.ok(callWith(calls, "issue", "comment"));
    assert.ok(callWith(calls, "--remove-label"));
  });

  it("fails the hand-back when the state read answers with neither OPEN nor CLOSED", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue view") echo "MERGED" ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    await assert.rejects(
      ghIssueTracker().handBack(TICKET, COMMENT),
      /neither OPEN nor CLOSED/,
    );
  });
});

describe("ghIssueTracker.comment", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  const TICKET: Ticket = {
    repo: PILOT,
    number: issueNumber(7),
    title: "Add the thing",
  };

  it("posts the given text on the ticket, in its own repo", async (t) => {
    const gh = await recordingGh(t, "");

    await ghIssueTracker().comment(TICKET, "Found something while working this.");

    const comment = callWith(await gh.calls(), "issue", "comment");
    assert.ok(comment, "the ticket should be commented on");
    assert.ok(comment.includes("7"));
    assert.equal(valueOf(comment, "--repo"), PILOT);
    assert.equal(
      valueOf(comment, "--body"),
      "Found something while working this.",
    );
  });

  it("touches no label", async (t) => {
    const gh = await recordingGh(t, "");

    await ghIssueTracker().comment(TICKET, "Found something while working this.");

    const calls = await gh.calls();
    assert.equal(callWith(calls, "--add-label"), undefined);
    assert.equal(callWith(calls, "--remove-label"), undefined);
    assert.equal(callWith(calls, "issue", "edit"), undefined);
    assert.equal(callWith(calls, "issue", "close"), undefined);
  });
});

describe("ghIssueTracker.createDiscoveredTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  const TICKET: Ticket = {
    repo: PILOT,
    number: issueNumber(7),
    title: "Add the thing",
  };

  const DISCOVERED_URL = "https://github.com/nadav-alon/pilot/issues/43";
  /** The discovered ticket's database id, which is what the edge takes. */
  const DISCOVERED_ID = "2159872999";

  const DISCOVERY = {
    title: "The retry loop never backs off",
    body: "Hammers the API on every failure.",
  };

  /** A tracker where creating, reading back and blocking all succeed. */
  const WORKING = [
    `case "$1 $2" in`,
    `  "issue create") echo ${DISCOVERED_URL} ;;`,
    `  "api repos/nadav-alon/pilot/issues/43") echo ${DISCOVERED_ID} ;;`,
    `  *) : ;;`,
    `esac`,
  ].join("\n");

  it("creates it in the ticket's own repo, carrying needs-triage and enhancement, never ready-for-agent", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createDiscoveredTicket(TICKET, DISCOVERY);

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create, "the ticket should be created with `gh issue create`");
    assert.equal(valueOf(create, "--repo"), PILOT);
    assert.ok(create.includes(NEEDS_TRIAGE_LABEL));
    assert.ok(create.includes(ENHANCEMENT_LABEL));
    assert.ok(!create.includes(READY_FOR_AGENT_LABEL));
  });

  it("creates a ready discovery's ticket carrying ready-for-agent, size:S and enhancement, never needs-triage", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createDiscoveredTicket(TICKET, {
      ...DISCOVERY,
      ready: true,
    });

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create, "the ticket should be created with `gh issue create`");
    assert.ok(create.includes(READY_FOR_AGENT_LABEL));
    assert.ok(create.includes(SIZE_S_LABEL));
    assert.ok(create.includes(ENHANCEMENT_LABEL));
    assert.ok(!create.includes(NEEDS_TRIAGE_LABEL));
  });

  it("never opens a discovered ticket carrying turboable, ready or not", async (t) => {
    const notReady = await recordingGh(t, WORKING);
    await ghIssueTracker().createDiscoveredTicket(TICKET, DISCOVERY);
    const notReadyCreate = callWith(await notReady.calls(), "issue", "create");
    assert.ok(notReadyCreate);
    assert.ok(!notReadyCreate.includes(TURBOABLE_LABEL));

    const ready = await recordingGh(t, WORKING);
    await ghIssueTracker().createDiscoveredTicket(TICKET, { ...DISCOVERY, ready: true });
    const readyCreate = callWith(await ready.calls(), "issue", "create");
    assert.ok(readyCreate);
    assert.ok(!readyCreate.includes(TURBOABLE_LABEL));
  });

  it("marks a ready discovery's ticket with the ready discovery label, for the chain guard", async (t) => {
    const gh = await recordingGh(t, WORKING);

    const discovered = await ghIssueTracker().createDiscoveredTicket(TICKET, {
      ...DISCOVERY,
      ready: true,
    });

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create);
    assert.ok(create.includes(READY_DISCOVERY_LABEL));
    assert.equal(discovered.readyDiscovery, true);
  });

  it("creates both labels first, since a project may have neither", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createDiscoveredTicket(TICKET, DISCOVERY);

    const calls = await gh.calls();
    const needsTriage = callWith(calls, "label", "create", NEEDS_TRIAGE_LABEL);
    const enhancement = callWith(calls, "label", "create", ENHANCEMENT_LABEL);
    const create = callWith(calls, "issue", "create");
    assert.ok(needsTriage, "needs-triage should be created");
    assert.ok(enhancement, "enhancement should be created");
    assert.ok(create);
    assert.ok(calls.indexOf(needsTriage) < calls.indexOf(create));
    assert.ok(calls.indexOf(enhancement) < calls.indexOf(create));
  });

  it("opens the ticket even where both labels already exist", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "label create") echo "label already exists" >&2; exit 1 ;;`,
        `  "issue create") echo ${DISCOVERED_URL} ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    const discovered = await ghIssueTracker().createDiscoveredTicket(
      TICKET,
      DISCOVERY,
    );

    assert.equal(discovered.number, 43);
  });

  it("names the given body and the ticket it was discovered while working", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createDiscoveredTicket(TICKET, DISCOVERY);

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create);
    assert.equal(valueOf(create, "--title"), DISCOVERY.title);
    const body = valueOf(create, "--body") ?? "";
    assert.match(body, /Hammers the API on every failure\./);
    assert.match(body, /Discovered while working #7\./);
  });

  it("answers with the new ticket", async (t) => {
    await recordingGh(t, WORKING);

    const discovered = await ghIssueTracker().createDiscoveredTicket(
      TICKET,
      DISCOVERY,
    );

    assert.equal(discovered.repo, PILOT);
    assert.equal(discovered.number, 43);
    assert.equal(discovered.title, DISCOVERY.title);
  });

  it("links the new issue as a sub-issue of subIssueOf, keyed on its database id", async (t) => {
    const gh = await recordingGh(t, WORKING);
    const supertask: Ticket = { repo: PILOT, number: issueNumber(9), title: "Big" };

    await ghIssueTracker().createDiscoveredTicket(TICKET, { ...DISCOVERY, subIssueOf: supertask });

    const link = callWith(await gh.calls(), "repos/nadav-alon/pilot/issues/9/sub_issues");
    assert.ok(link, "the discovered ticket should be linked under the supertask");
    assert.ok(link.includes(`sub_issue_id=${DISCOVERED_ID}`));
  });

  it("falls back to a parent reference in its body where sub-issues are unavailable", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${DISCOVERED_URL} ;;`,
        `  "api repos/nadav-alon/pilot/issues/43") echo ${DISCOVERED_ID} ;;`,
        `  "api --method") echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );
    const supertask: Ticket = { repo: PILOT, number: issueNumber(9), title: "Big" };

    await ghIssueTracker().createDiscoveredTicket(TICKET, { ...DISCOVERY, subIssueOf: supertask });

    const edit = callWith(await gh.calls(), "issue", "edit");
    assert.ok(edit, "the discovered ticket's body should carry the reference instead");
    const body = valueOf(edit, "--body") ?? "";
    assert.match(body, /^Part of #9\./);
    assert.match(body, /Hammers the API on every failure\./);
  });

  it("warns and still answers with the ticket when linking it fails, rather than refusing the discovery", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${DISCOVERED_URL} ;;`,
        `  "api repos/nadav-alon/pilot/issues/43") echo ${DISCOVERED_ID} ;;`,
        `  "api --method") echo "denied" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );
    const warn = t.mock.method(console, "warn", () => undefined);
    const supertask: Ticket = { repo: PILOT, number: issueNumber(9), title: "Big" };

    const discovered = await ghIssueTracker().createDiscoveredTicket(TICKET, {
      ...DISCOVERY,
      subIssueOf: supertask,
    });

    assert.equal(discovered.number, 43);
    assert.match(String(warn.mock.calls[0]?.arguments[0]), /Opened #43 .* could not link it to #9/s);
  });

  it("adds no sub-issue link when subIssueOf is absent", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createDiscoveredTicket(TICKET, DISCOVERY);

    assert.equal(callWith(await gh.calls(), "sub_issues"), undefined);
  });

  it("adds no edge when blocking is not asked for", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createDiscoveredTicket(TICKET, DISCOVERY);

    assert.equal(
      callWith(
        await gh.calls(),
        "repos/nadav-alon/pilot/issues/7/dependencies/blocked_by",
      ),
      undefined,
    );
  });

  it("blocks the ticket, keyed on the new issue's database id, when asked", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createDiscoveredTicket(TICKET, {
      ...DISCOVERY,
      blocking: true,
    });

    const edge = callWith(await gh.calls(), "api", "--method", "POST");
    assert.ok(edge, "a blocked_by edge should be added");
    assert.ok(
      edge.includes("repos/nadav-alon/pilot/issues/7/dependencies/blocked_by"),
    );
    // The discovered issue's database id, never its `#number` or node id.
    assert.equal(valueOf(edge, "-F"), `issue_id=${DISCOVERED_ID}`);
  });

  it("reports a refused edge without losing the created issue", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${DISCOVERED_URL} ;;`,
        `  "api repos/nadav-alon/pilot/issues/43") echo ${DISCOVERED_ID} ;;`,
        `  "api --method") echo "gh: Forbidden (HTTP 403)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    // The discovery is not lost — it exists and is triageable — but the
    // rejection is where the developer learns it, since nothing else names
    // both the created issue and the refused edge.
    await assert.rejects(
      ghIssueTracker().createDiscoveredTicket(TICKET, {
        ...DISCOVERY,
        blocking: true,
      }),
      /Opened #43 in nadav-alon\/pilot .* could not block #7/s,
    );
  });
});

describe("ghIssueTracker.blockOnIfOpen", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const DATA_PLATFORM = repoSlug("nadav-alon/data-platform");

  const TICKET: Ticket = {
    repo: PILOT,
    number: issueNumber(7),
    title: "Add the thing",
  };

  const PREREQUISITE_ID = "2159872999";

  /** A tracker where the prerequisite reads open and blocking succeeds. */
  const OPEN = [
    `case "$1 $2" in`,
    `  "issue view") echo "OPEN" ;;`,
    `  "api repos/nadav-alon/pilot/issues/3") echo ${PREREQUISITE_ID} ;;`,
    `  "api repos/nadav-alon/data-platform/issues/9") echo ${PREREQUISITE_ID} ;;`,
    `  *) : ;;`,
    `esac`,
  ].join("\n");

  it("answers true and adds the edge, keyed on the prerequisite's own database id, when it is open", async (t) => {
    const gh = await recordingGh(t, OPEN);

    const blocked = await ghIssueTracker().blockOnIfOpen(TICKET, {
      repo: PILOT,
      number: issueNumber(3),
    });

    assert.equal(blocked, true);
    const view = callWith(await gh.calls(), "issue", "view", "3");
    assert.ok(view, "the prerequisite's own state should be read");
    assert.equal(valueOf(view, "--repo"), PILOT);
    const edge = callWith(await gh.calls(), "api", "--method", "POST");
    assert.ok(edge, "a blocked_by edge should be added");
    assert.ok(edge.includes("repos/nadav-alon/pilot/issues/7/dependencies/blocked_by"));
    assert.equal(valueOf(edge, "-F"), `issue_id=${PREREQUISITE_ID}`);
  });

  it("names another project's repo when the prerequisite lives there, and still blocks the ticket in its own", async (t) => {
    const gh = await recordingGh(t, OPEN);

    const blocked = await ghIssueTracker().blockOnIfOpen(TICKET, {
      repo: DATA_PLATFORM,
      number: issueNumber(9),
    });

    assert.equal(blocked, true);
    const view = callWith(await gh.calls(), "issue", "view", "9");
    assert.equal(valueOf(view, "--repo"), DATA_PLATFORM);
    const edge = callWith(await gh.calls(), "api", "--method", "POST");
    assert.ok(edge?.includes("repos/nadav-alon/pilot/issues/7/dependencies/blocked_by"));
  });

  it("answers false and adds no edge when the prerequisite is closed", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue view") echo "CLOSED" ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    const blocked = await ghIssueTracker().blockOnIfOpen(TICKET, {
      repo: PILOT,
      number: issueNumber(3),
    });

    assert.equal(blocked, false);
    assert.equal(callWith(await gh.calls(), "api", "--method", "POST"), undefined);
  });

  it("answers false and adds no edge when the prerequisite does not exist", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue view") echo "Could not resolve to an issue or pull request with the number of 3. (repository.issue)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    const blocked = await ghIssueTracker().blockOnIfOpen(TICKET, {
      repo: PILOT,
      number: issueNumber(3),
    });

    assert.equal(blocked, false);
    assert.equal(callWith(await gh.calls(), "api", "--method", "POST"), undefined);
  });

  it("raises a read failure that is not a not-found, rather than guessing whether the prerequisite is open", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue view") echo "rate limited" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    await assert.rejects(
      ghIssueTracker().blockOnIfOpen(TICKET, { repo: PILOT, number: issueNumber(3) }),
      /rate limited/,
    );
  });

  it("raises when the state read answers with neither OPEN nor CLOSED", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue view") echo "MERGED" ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    await assert.rejects(
      ghIssueTracker().blockOnIfOpen(TICKET, { repo: PILOT, number: issueNumber(3) }),
      /neither OPEN nor CLOSED/,
    );
  });
});

/**
 * One issue as `gh issue list` answers for it: every field the adapter asks
 * for, filled in as a ticket with none of it — no body, sub-issues, blockers
 * or labels — unless `fields` names its own. Each listing test sets only the
 * fields it is about.
 *
 * The shape (`blockedBy: { nodes, totalCount }`, `parent` and each
 * `blockedBy.nodes` entry as `{ id, number, state, title, url }`, each label
 * as `{ id, name, description, color }`) was captured once against a real
 * repo, not hand-invented: `gh --version` 2.101.0, running
 * `gh issue list --repo nadav-alon/side-projects-manager --state open
 * --limit 2 --json number,title,body,blockedBy,parent,labels`.
 */
function rawIssue(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    body: "",
    blockedBy: { nodes: [], totalCount: 0 },
    parent: null,
    labels: [],
    ...fields,
  };
}

// `printf '%s'` rather than `echo`: `/bin/sh`'s builtin `echo` interprets
// `\n` in its argument on some shells (dash's is XSI-conformant), turning
// the `\n` a body with a blank line in it serializes to back into a raw
// newline and breaking the JSON `gh` is meant to answer with.
function listing(rawIssues: Record<string, unknown>[]): string {
  return `printf '%s' '${JSON.stringify(rawIssues.map(rawIssue))}'`;
}

/** A blocker or parent as `blockedBy.nodes` and `parent` report one. */
function linkedIssue(
  repo: string,
  number: number,
  state: "OPEN" | "CLOSED" = "OPEN",
): Record<string, unknown> {
  return {
    id: `I_${repo}_${number}`,
    number,
    state,
    title: `Issue ${number}`,
    url: `https://github.com/${repo}/issues/${number}`,
  };
}

/** A raw issue carrying `labels` by name, the way label-reading tests need. */
function issue(
  number: number,
  labels: string[],
  body = "",
): Record<string, unknown> {
  return rawIssue({
    number,
    title: `Ticket ${number}`,
    body,
    labels: labels.map((name) => ({
      id: `LA_${name}`,
      name,
      description: "",
      color: "ededed",
    })),
  });
}

describe("ghIssueTracker.listOpenIssues — every open issue", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("asks for every open issue, whatever its labels, with its parent", async (t) => {
    const gh = await recordingGh(t, listing([]));

    await ghIssueTracker().listOpenIssues(PILOT);

    const list = callWith(await gh.calls(), "issue", "list");
    assert.ok(list);
    // State filtering itself now lives in `gh`, not the adapter, so a stub
    // fixture can't prove closed issues are excluded — only that `--state
    // open` is the filter asked for.
    assert.equal(valueOf(list, "--state"), "open");
    assert.equal(valueOf(list, "--label"), undefined);
    assert.ok(valueOf(list, "--json")?.split(",").includes("parent"));
  });

  it("returns an open issue without ready-for-agent, with its priority label", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 205,
          title: "Spec: the thing",
          labels: [{ name: READY_FOR_HUMAN_LABEL }, { name: "priority:1" }],
        },
      ]),
    );

    const { issues: listed } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.ticket.number, 205);
    assert.equal(listed[0]?.eligible, false);
    assert.equal(listed[0]?.ticket.priority, 1);
  });

  it("marks an issue carrying ready-for-agent as eligible", async (t) => {
    await recordingGh(
      t,
      listing([
        { number: 7, title: "Add the thing", labels: [{ name: READY_FOR_AGENT_LABEL }] },
      ]),
    );

    const { issues: listed } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(listed[0]?.eligible, true);
    assert.equal(listed[0]?.ticket.title, "Add the thing");
    assert.equal(listed[0]?.ticket.repo, PILOT);
  });

  it("rejects an issue number that is not a positive integer, loudly", async (t) => {
    await recordingGh(t, listing([{ number: 0, title: "Add the thing" }]));

    await assert.rejects(ghIssueTracker().listOpenIssues(PILOT), {
      message: /"number" must be a positive integer, got 0/,
    });
  });
});

describe("ghIssueTracker.listOpenIssues — parent", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("reports a sub-issue's parent number where the parent is in the same repo", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 208,
          title: "Part of the spec",
          parent: linkedIssue("nadav-alon/pilot", 205),
        },
      ]),
    );

    const { issues: listed } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(listed[0]?.parent, 205);
  });

  it("reports no parent where the parent is in another repo", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 208,
          title: "Part of a spec elsewhere",
          parent: linkedIssue("nadav-alon/elsewhere", 205),
        },
      ]),
    );

    const { issues: listed } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(listed[0]?.parent, undefined);
  });

  it("reports no parent for an issue that is no one's sub-issue", async (t) => {
    await recordingGh(t, listing([{ number: 7, title: "Add the thing" }]));

    const { issues: listed } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(listed[0]?.parent, undefined);
  });

  it("rejects a parent number that is not a positive integer, loudly", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 208,
          title: "Part of the spec",
          parent: linkedIssue("nadav-alon/pilot", 0),
        },
      ]),
    );

    await assert.rejects(ghIssueTracker().listOpenIssues(PILOT), {
      message: /"parent.number" must be a positive integer, got 0/,
    });
  });
});

describe("ghIssueTracker.listOpenIssues — announceable", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("marks an enhancement with no parent, and no other ticket", async (t) => {
    await recordingGh(
      t,
      listing([
        issue(1, ["enhancement"]),
        issue(2, ["bug"]),
        { ...issue(3, ["enhancement"]), parent: linkedIssue("nadav-alon/pilot", 1) },
      ]),
    );

    const { issues: listed } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(
      listed.map((entry) => entry.ticket.announceable),
      [true, undefined, undefined],
    );
  });
});

/**
 * Telling a review ticket from an implementation ticket on a fresh process,
 * where `createReviewTicket`'s own answer is long gone: the only thing that
 * survives is what got written to GitHub, so this is read back from the body
 * rather than asserted against anything the adapter remembers.
 */
describe("ghIssueTracker.listOpenIssues — review tickets", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/12",
  );

  it("carries the pull request a review ticket's body names", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 42,
          title: "Review the draft pull request for #7",
          body: `Review ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues.length, 1);
    assert.deepEqual(issues[0]?.ticket.pullRequest, {
      kind: "review",
      url: PULL_REQUEST,
    });
  });

  it("leaves an implementation ticket's pull request unset", async (t) => {
    await recordingGh(
      t,
      listing([{ number: 7, title: "Add the thing", body: "Do the thing." }]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues.length, 1);
    assert.equal(issues[0]?.ticket.pullRequest, undefined);
  });

  it("does not mistake an unrelated body for a review's", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 9,
          title: "Review the draft pull request for #7",
          body: `See also ${PULL_REQUEST}.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.pullRequest, undefined);
  });

  /**
   * `linkToParent`'s fallback, for a tracker without sub-issues, prepends
   * `Part of #N.` ahead of the review sentence — so the sentence is no
   * longer the whole body, and a match anchored to the body's start would
   * miss it every morning after the one that created it.
   */
  it("still carries the pull request when the body also names its parent", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 42,
          title: "Review the draft pull request for #7",
          body: `Part of #7.\n\nReview ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.ticket.pullRequest, {
      kind: "review",
      url: PULL_REQUEST,
    });
  });

  it("asks for the body, since it is the only place the association survives", async (t) => {
    const gh = await recordingGh(t, listing([]));

    await ghIssueTracker().listOpenIssues(PILOT);

    const list = callWith(await gh.calls(), "issue", "list");
    assert.ok(list);
    assert.equal(
      valueOf(list, "--json"),
      "number,title,body,blockedBy,parent,labels,author",
    );
  });
});

/**
 * Telling an apply-review ticket from a review and from an implementation
 * ticket, the same way `REVIEW_BODY` is told apart: the apply-review line is
 * written by the apply-review workflow, never by this adapter, so it is read
 * back from the body exactly as a review's association is.
 */
describe("ghIssueTracker.listOpenIssues — apply-review tickets", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/12",
  );

  it("carries the pull request an apply-review ticket's body names", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 42,
          title: "Apply the review",
          body: `Apply the review on ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues.length, 1);
    assert.deepEqual(issues[0]?.ticket.pullRequest, {
      kind: "apply-review",
      url: PULL_REQUEST,
    });
  });

  it("never mistakes a review body and an apply-review body for each other", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 8,
          title: "Review the draft pull request for #7",
          body: `Review ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
        {
          number: 9,
          title: "Apply the review",
          body: `Apply the review on ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(
      issues.map(({ ticket }) => ticket.pullRequest?.kind),
      ["review", "apply-review"],
    );
  });

  it("reads a body carrying both lines as a review", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 9,
          title: "Apply the review",
          body: `Apply the review on ${PULL_REQUEST}, the draft pull request opened for #7.\n\nReview ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.pullRequest?.kind, "review");
  });

  it("reads past a malformed review line to a well-formed apply-review line", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 9,
          title: "Apply the review",
          body: `Review not-a-url, the draft pull request opened for #7.\n\nApply the review on ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.ticket.pullRequest, {
      kind: "apply-review",
      url: PULL_REQUEST,
    });
  });

  it("treats a malformed apply-review line as an implementation ticket", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 9,
          title: "Apply the review",
          body: "Apply the review on not-a-url, the draft pull request opened for #7.",
        },
        {
          number: 10,
          title: "Apply the review",
          body: `Apply the review on ${PULL_REQUEST}, the draft pull request opened for it.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues.length, 2);
    assert.equal(issues[0]?.ticket.pullRequest, undefined);
    assert.equal(issues[1]?.ticket.pullRequest, undefined);
  });

  /**
   * `linkToParent`'s fallback, for a tracker without sub-issues, prepends
   * `Part of #N.` ahead of the review sentence — the apply-review workflow's
   * own body writes the same shape, so the association survives it too.
   */
  it("still carries the pull request when the body also names its parent", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 42,
          title: "Apply the review",
          body: `Part of #7.\n\nApply the review on ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.ticket.pullRequest, {
      kind: "apply-review",
      url: PULL_REQUEST,
    });
  });
});

/**
 * Telling a rebase ticket from a review, an apply-review and an
 * implementation ticket, the same way `APPLY_REVIEW_BODY` is told apart: the
 * rebase line is written by the `/rebase` workflow, never by this adapter, so
 * it is read back from the body exactly as a review's or an apply-review's
 * association is.
 */
describe("ghIssueTracker.listOpenIssues — rebase tickets", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const PULL_REQUEST = pullRequestUrl(
    "https://github.com/nadav-alon/pilot/pull/12",
  );

  it("carries the pull request a rebase ticket's body names", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 42,
          title: "Rebase #7",
          body: `Rebase ${PULL_REQUEST}, the pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues.length, 1);
    assert.deepEqual(issues[0]?.ticket.pullRequest, {
      kind: "rebase",
      url: PULL_REQUEST,
    });
  });

  /**
   * `rebase.yml` reaches a project only at scaffold time, so a project
   * scaffolded before "draft" was dropped from the line still writes it.
   */
  it("still carries the pull request when the body names it draft", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 42,
          title: "Rebase #7",
          body: `Rebase ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues.length, 1);
    assert.deepEqual(issues[0]?.ticket.pullRequest, {
      kind: "rebase",
      url: PULL_REQUEST,
    });
  });

  it("never mistakes a rebase body and an apply-review body for each other", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 9,
          title: "Apply the review",
          body: `Apply the review on ${PULL_REQUEST}, the draft pull request opened for #7.`,
        },
        {
          number: 10,
          title: "Rebase #7",
          body: `Rebase ${PULL_REQUEST}, the pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(
      issues.map(({ ticket }) => ticket.pullRequest?.kind),
      ["apply-review", "rebase"],
    );
  });

  it("reads past a malformed apply-review line to a well-formed rebase line", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 9,
          title: "Rebase #7",
          body: `Apply the review on not-a-url, the draft pull request opened for #7.\n\nRebase ${PULL_REQUEST}, the pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.ticket.pullRequest, {
      kind: "rebase",
      url: PULL_REQUEST,
    });
  });

  it("treats a malformed rebase line as an implementation ticket", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 9,
          title: "Rebase #7",
          body: "Rebase not-a-url, the pull request opened for #7.",
        },
        {
          number: 10,
          title: "Rebase #7",
          body: `Rebase ${PULL_REQUEST}, the pull request opened for it.`,
        },
        {
          number: 11,
          title: "Rebase #7",
          body: `Rebasing ${PULL_REQUEST}, the pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues.length, 3);
    assert.equal(issues[0]?.ticket.pullRequest, undefined);
    assert.equal(issues[1]?.ticket.pullRequest, undefined);
    assert.equal(issues[2]?.ticket.pullRequest, undefined);
  });

  /**
   * `linkToParent`'s fallback, for a tracker without sub-issues, prepends
   * `Part of #N.` ahead of the review sentence — a rebase ticket's own body
   * would carry the same shape, so the association survives it too.
   */
  it("still carries the pull request when the body also names its parent", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 42,
          title: "Rebase #7",
          body: `Part of #7.\n\nRebase ${PULL_REQUEST}, the pull request opened for #7.`,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.ticket.pullRequest, {
      kind: "rebase",
      url: PULL_REQUEST,
    });
  });
});

/**
 * A ticket's model label, read from the labels the same listing carries.
 * What a label says is `modelLabelOf`'s to decide; these check that the
 * adapter hands it every label a ticket has, and only that ticket's.
 */
describe("ghIssueTracker.listOpenIssues — model labels", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("names no model for a ticket without a model label", async (t) => {
    await recordingGh(t, listing([issue(7, [READY_FOR_AGENT_LABEL, "enhancement"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.modelLabel, undefined);
  });

  it("names the model a ticket labelled model:opus asks for", async (t) => {
    await recordingGh(t, listing([issue(7, [READY_FOR_AGENT_LABEL, "model:opus"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.ticket.modelLabel, {
      kind: "named",
      name: modelName("opus"),
    });
  });

  it("passes a name no Claude model uses through unchanged", async (t) => {
    await recordingGh(t, listing([issue(7, ["model:GPT-9-Turbo"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.ticket.modelLabel, {
      kind: "named",
      name: modelName("GPT-9-Turbo"),
    });
  });

  it("marks a ticket with two model labels as conflicting, with both names", async (t) => {
    await recordingGh(t, listing([issue(7, ["model:opus", "model:haiku"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues.length, 1, "a conflicting ticket is still returned");
    assert.deepEqual(issues[0]?.ticket.modelLabel, {
      kind: "conflicting",
      names: [modelName("opus"), modelName("haiku")],
      labels: ["model:opus", "model:haiku"],
    });
  });

  it("marks a ticket whose model label names no usable model as unusable", async (t) => {
    await recordingGh(t, listing([issue(7, ["model:claude opus"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues.length, 1, "an unusable ticket is still returned");
    assert.deepEqual(issues[0]?.ticket.modelLabel, {
      kind: "unusable",
      labels: ["model:claude opus"],
    });
  });

  it("reads a review ticket's own labels, not its parent's", async (t) => {
    const pullRequest = "https://github.com/nadav-alon/pilot/pull/12";
    await recordingGh(
      t,
      listing([
        issue(7, ["model:opus"]),
        issue(
          42,
          [READY_FOR_AGENT_LABEL],
          `Review ${pullRequest}, the draft pull request opened for #7.`,
        ),
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    const review = issues.find((issue) => issue.ticket.number === 42)?.ticket;
    assert.deepEqual(review?.pullRequest, { kind: "review", url: pullRequest });
    assert.equal(review?.modelLabel, undefined);
  });

  it("reads the labels afresh on every call", async (t) => {
    const listing = path.join(await tempHome("gh-listing"), "issues.json");
    await recordingGh(t, `cat ${listing}`);
    const tracker = ghIssueTracker();

    await writeFile(listing, JSON.stringify([issue(7, ["model:opus"])]));
    const { issues: before } = await tracker.listOpenIssues(PILOT);
    await writeFile(listing, JSON.stringify([issue(7, ["model:sonnet"])]));
    const { issues: after } = await tracker.listOpenIssues(PILOT);

    assert.deepEqual(before[0]?.ticket.modelLabel, { kind: "named", name: modelName("opus") });
    assert.deepEqual(after[0]?.ticket.modelLabel, { kind: "named", name: modelName("sonnet") });
  });
});

/**
 * A ticket's size label, read from the labels the same listing carries.
 * What a label says is `sizeLabelOf`'s to decide; these check that the
 * adapter hands it every label a ticket has.
 */
describe("ghIssueTracker.listOpenIssues — size labels", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("declares no size for a ticket without a size label", async (t) => {
    await recordingGh(t, listing([issue(7, [READY_FOR_AGENT_LABEL, "enhancement"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.sizeLabel, undefined);
  });

  it("declares the size a ticket labelled size:M asks for", async (t) => {
    await recordingGh(t, listing([issue(7, [READY_FOR_AGENT_LABEL, "size:M"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.ticket.sizeLabel, { kind: "declared", size: "M" });
  });

  it("marks a ticket whose size label names no recognised size as unusable", async (t) => {
    await recordingGh(t, listing([issue(7, ["size:huge"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.ticket.sizeLabel, {
      kind: "unusable",
      labels: ["size:huge"],
    });
  });
});

/**
 * Whether a ticket is a supertask, per `isSupertask`: declared by the
 * supertask label, read from the same listing as every other label, never
 * inferred from a sub-issue count.
 */
describe("ghIssueTracker.listOpenIssues — supertask label", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("reads a ticket carrying the supertask label as a supertask", async (t) => {
    await recordingGh(t, listing([issue(7, ["supertask"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(isSupertask(issues[0]!.ticket), true);
  });

  it("does not read an ordinary ticket as a supertask", async (t) => {
    await recordingGh(t, listing([issue(7, [READY_FOR_AGENT_LABEL])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(isSupertask(issues[0]!.ticket), false);
  });
});

/**
 * Whether a ticket is a spec review, per `isSpecReviewTicket`: declared by
 * the spec review label, read from the same listing as every other label,
 * and only where the ticket carries no pull request binding.
 */
describe("ghIssueTracker.listOpenIssues — spec review label", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("reads a ticket carrying the spec review label as a spec review", async (t) => {
    await recordingGh(t, listing([issue(7, ["spec-review"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(isSpecReviewTicket(issues[0]!.ticket), true);
  });

  it("does not read an ordinary ticket as a spec review", async (t) => {
    await recordingGh(t, listing([issue(7, [READY_FOR_AGENT_LABEL])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(isSpecReviewTicket(issues[0]!.ticket), false);
  });
});

describe("ghIssueTracker.listOpenIssues — blockers", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("carries how many of a ticket's blockers are still open, not how many it has", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 56,
          title: "Waits on others",
          blockedBy: {
            nodes: [
              linkedIssue("nadav-alon/pilot", 55),
              linkedIssue("nadav-alon/pilot", 54),
              linkedIssue("nadav-alon/pilot", 53, "CLOSED"),
            ],
            totalCount: 3,
          },
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.openBlockers, 2);
  });

  it("counts an open blocker in another repo as blocking", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 56,
          title: "Waits on another project",
          blockedBy: {
            nodes: [linkedIssue("nadav-alon/elsewhere", 12)],
            totalCount: 1,
          },
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.openBlockers, 1);
  });

  it("reports the numbers of its open blockers in the same repo, not closed or cross-repo ones", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 56,
          title: "Waits on others",
          blockedBy: {
            nodes: [
              linkedIssue("nadav-alon/pilot", 55),
              linkedIssue("nadav-alon/pilot", 53, "CLOSED"),
              linkedIssue("nadav-alon/elsewhere", 54),
              linkedIssue("nadav-alon/pilot", 52),
            ],
            totalCount: 4,
          },
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.openBlockerNumbers, [55, 52]);
  });

  describe("a closed release ticket as a blocker", () => {
    const blockedByRelease = (title: string) =>
      listing([
        {
          number: 478,
          title: "Bump the pin",
          blockedBy: {
            nodes: [{ ...linkedIssue("nadav-alon/pilot", 580, "CLOSED"), title }],
            totalCount: 1,
          },
        },
      ]);

    /** `gh`, answering the issue listing and a tag lookup that finds the tag or not. */
    const ghWith = (list: string, tagExists: boolean) =>
      `case "$1" in api) ${
        tagExists ? "echo v0.32.1" : "echo 'gh: Not Found (HTTP 404)' >&2; exit 1"
      } ;; *) ${list} ;; esac`;

    it("still blocks while the tag it names does not exist", async (t) => {
      const gh = await recordingGh(t, ghWith(blockedByRelease("Release v0.32.1"), false));

      const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

      assert.equal(issues[0]?.ticket.openBlockers, 1);
      assert.deepEqual(issues[0]?.openBlockers, [{ repo: "nadav-alon/pilot", number: 580 }]);
      assert.ok(callWith(await gh.calls(), "api", "repos/nadav-alon/pilot/git/ref/tags/v0.32.1"));
    });

    it("stops blocking once the tag exists", async (t) => {
      await recordingGh(t, ghWith(blockedByRelease("Release v0.32.1"), true));

      const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

      assert.equal(issues[0]?.ticket.openBlockers, undefined);
    });

    it("leaves a closed blocker that is not a release ticket alone", async (t) => {
      await recordingGh(t, ghWith(blockedByRelease("Add the thing"), false));

      const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

      assert.equal(issues[0]?.ticket.openBlockers, undefined);
    });

    it("keeps blocking when the tag lookup fails for another reason", async (t) => {
      await recordingGh(
        t,
        `case "$1" in api) echo 'gh: rate limit (HTTP 403)' >&2; exit 1 ;; *) ${blockedByRelease("Release v0.32.1")} ;; esac`,
      );

      const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

      assert.equal(issues[0]?.ticket.openBlockers, 1);
    });

    it("reads a lowercase title as a release ticket", async (t) => {
      await recordingGh(t, ghWith(blockedByRelease("release v0.32.1"), false));

      const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

      assert.equal(issues[0]?.ticket.openBlockers, 1);
    });

    it("looks the tag up on the blocker's repo, not the blocked ticket's", async (t) => {
      const gh = await recordingGh(
        t,
        ghWith(
          listing([
            {
              number: 478,
              title: "Bump the pin",
              blockedBy: {
                nodes: [
                  { ...linkedIssue("nadav-alon/other", 9, "CLOSED"), title: "Release v1.0.0" },
                ],
                totalCount: 1,
              },
            },
          ]),
          true,
        ),
      );

      await ghIssueTracker().listOpenIssues(PILOT);

      assert.ok(callWith(await gh.calls(), "api", "repos/nadav-alon/other/git/ref/tags/v1.0.0"));
    });

    it("reads a blocker payload without a title as not a release ticket", async (t) => {
      const { title: _title, ...untitled } = linkedIssue("nadav-alon/pilot", 580, "CLOSED");
      await recordingGh(
        t,
        listing([
          { number: 478, title: "Bump", blockedBy: { nodes: [untitled], totalCount: 1 } },
        ]),
      );

      const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

      assert.equal(issues[0]?.ticket.openBlockers, undefined);
    });

    it("looks a shared release blocker up once per listing", async (t) => {
      const blocker = {
        nodes: [{ ...linkedIssue("nadav-alon/pilot", 580, "CLOSED"), title: "Release v0.32.1" }],
        totalCount: 1,
      };
      const gh = await recordingGh(
        t,
        ghWith(
          listing([
            { number: 1, title: "A", blockedBy: blocker },
            { number: 2, title: "B", blockedBy: blocker },
          ]),
          true,
        ),
      );

      await ghIssueTracker().listOpenIssues(PILOT);

      const lookups = (await gh.calls()).filter((call) => call.includes("api"));
      assert.equal(lookups.length, 1);
    });
  });

  it("reports the names of every label an issue carries", async (t) => {
    await recordingGh(t, listing([issue(7, ["needs-triage", "enhancement"])]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.labels, ["needs-triage", "enhancement"]);
  });

  it("names every open blocker with its repo, closed ones left out", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 56,
          title: "Waits on others",
          blockedBy: {
            nodes: [
              linkedIssue("nadav-alon/pilot", 55),
              linkedIssue("nadav-alon/pilot", 53, "CLOSED"),
              linkedIssue("nadav-alon/elsewhere", 54),
            ],
            totalCount: 3,
          },
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.openBlockers, [
      { repo: "nadav-alon/pilot", number: 55 },
      { repo: "nadav-alon/elsewhere", number: 54 },
    ]);
  });

  it("reports no blocker numbers for an issue nothing open blocks", async (t) => {
    await recordingGh(t, listing([{ number: 7, title: "Add the thing" }]));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.deepEqual(issues[0]?.openBlockerNumbers, []);
  });

  it("leaves openBlockers unset once every blocker has closed", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 54,
          title: "Was waiting",
          blockedBy: {
            nodes: [linkedIssue("nadav-alon/pilot", 47, "CLOSED")],
            totalCount: 1,
          },
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.openBlockers, undefined);
  });

  it("leaves openBlockers unset for a ticket nothing blocks", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 7,
          title: "Add the thing",
          blockedBy: { nodes: [], totalCount: 0 },
      parent: null,
        },
      ]),
    );

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.openBlockers, undefined);
  });

  it("rejects a blocker number that is not a positive integer, loudly", async (t) => {
    await recordingGh(
      t,
      listing([
        {
          number: 56,
          title: "Waits on others",
          blockedBy: {
            nodes: [linkedIssue("nadav-alon/pilot", 0)],
            totalCount: 1,
          },
        },
      ]),
    );

    await assert.rejects(ghIssueTracker().listOpenIssues(PILOT), {
      message: /"blockedBy.nodes.number" must be a positive integer, got 0/,
    });
  });
});

describe("ghIssueTracker.listOpenIssues — ticket priority", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  function labelled(...names: string[]): string {
    const issue = {
      number: 7,
      title: "Add the thing",
      body: "",
      blockedBy: { nodes: [], totalCount: 0 },
      parent: null,
      labels: names.map((name) => ({ name })),
    };
    return `printf '%s' '${JSON.stringify([issue])}'`;
  }

  it("carries the level a priority label names", async (t) => {
    await recordingGh(t, labelled(READY_FOR_AGENT_LABEL, "priority:2"));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.priority, 2);
  });

  it("reads a priority label whatever its case, as GitHub matches labels", async (t) => {
    await recordingGh(t, labelled("Priority:2"));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.priority, 2);
  });

  it("counts a ticket carrying several levels as its smallest", async (t) => {
    await recordingGh(t, labelled("priority:3", "priority:1"));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.priority, 1);
  });

  for (const label of ["priority:7", "priority:high", "priority:"]) {
    it(`ignores ${label}, which names none of the three levels`, async (t) => {
      await recordingGh(t, labelled(label));

      const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

      assert.equal(issues[0]?.ticket.priority, undefined);
    });
  }

  it("leaves priority unset for a ticket carrying no priority label", async (t) => {
    await recordingGh(t, labelled(READY_FOR_AGENT_LABEL, "enhancement"));

    const { issues } = await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(issues[0]?.ticket.priority, undefined);
  });
});

describe("ghIssueTracker.listOpenIssues — truncated backlog", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  /** `count` eligible issues, newest first, the order `gh issue list` answers in. */
  function newestFirst(count: number): string {
    const all = Array.from({ length: count }, (_, index) => ({
      number: count - index,
      title: `Ticket ${count - index}`,
      body: "",
      blockedBy: { nodes: [], totalCount: 0 },
      parent: null,
      labels: [],
    }));
    return `printf '%s' '${JSON.stringify(all)}'`;
  }

  it("asks for one more issue than it reads, so it can tell a full backlog from a longer one", async (t) => {
    const gh = await recordingGh(t, newestFirst(0));

    await ghIssueTracker().listOpenIssues(PILOT);

    const list = callWith(await gh.calls(), "issue", "list");
    assert.ok(list);
    assert.equal(valueOf(list, "--limit"), "301");
  });

  it("reads the newest 300 of 301 open issues and says it was truncated", async (t) => {
    await recordingGh(t, newestFirst(301));

    const { issues, truncated } =
      await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(truncated, true);
    assert.equal(issues.length, 300);
    assert.equal(issues[0]?.ticket.number, 301);
    assert.ok(!issues.some((issue) => issue.ticket.number === 1));
  });

  it("reads all of 300 open issues and says it was not truncated", async (t) => {
    await recordingGh(t, newestFirst(300));

    const { issues, truncated } =
      await ghIssueTracker().listOpenIssues(PILOT);

    assert.equal(truncated, false);
    assert.equal(issues.length, 300);
    assert.ok(issues.some((issue) => issue.ticket.number === 1));
  });
});

describe("ghIssueTracker.closeReviewTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const REVIEW: ReviewTicket = {
    repo: PILOT,
    number: issueNumber(42),
    title: "Review the draft pull request for #7",
    pullRequest: {
      kind: "review",
      url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
    },
  };

  it("closes the review ticket in its own repo", async (t) => {
    const gh = await recordingGh(t, ": ");

    await ghIssueTracker().closeReviewTicket(REVIEW);

    const close = callWith(await gh.calls(), "issue", "close");
    assert.ok(close, "the review should be closed with `gh issue close`");
    assert.equal(valueOf(close, "--repo"), PILOT);
    assert.ok(close.includes("42"));
  });

  it("takes ready-for-agent off, so a reopened review is not back in the queue", async (t) => {
    const gh = await recordingGh(t, ": ");

    await ghIssueTracker().closeReviewTicket(REVIEW);

    const calls = await gh.calls();
    const close = callWith(calls, "issue", "close");
    const removed = callWith(calls, "--remove-label");
    assert.ok(removed, "ready-for-agent should be removed");
    assert.equal(valueOf(removed, "--remove-label"), READY_FOR_AGENT_LABEL);
    assert.equal(valueOf(removed, "--repo"), PILOT);
    assert.ok(removed.includes("42"));
    // Closed before unlabelled, so a caller who never learns whether the
    // label removal succeeded still finds a closed review, never an open one.
    assert.ok(close, "the ticket should be closed first");
    assert.ok(calls.indexOf(close) < calls.indexOf(removed));
  });

  it("still closes the review when only the label removal is refused", async (t) => {
    await recordingGh(
      t,
      [
        `case "$*" in`,
        `  *--remove-label*) echo "HTTP 403" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );
    t.mock.method(console, "warn", () => undefined);

    // The review is closed either way — a caller told this failed would
    // report a review that is not closed, sending the developer to close one
    // that already is.
    await ghIssueTracker().closeReviewTicket(REVIEW);
  });

  it("closes with a comment when given one, for a review whose pull request already resolved", async (t) => {
    const gh = await recordingGh(t, ": ");

    await ghIssueTracker().closeReviewTicket(REVIEW, "already merged");

    const close = callWith(await gh.calls(), "issue", "close");
    assert.ok(close);
    assert.equal(valueOf(close, "--comment"), "already merged");
  });

  it("closes without a --comment flag when given none", async (t) => {
    const gh = await recordingGh(t, ": ");

    await ghIssueTracker().closeReviewTicket(REVIEW);

    const close = callWith(await gh.calls(), "issue", "close");
    assert.ok(close);
    assert.ok(!close.includes("--comment"));
  });
});

describe("ghIssueTracker.closeApplyReviewTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const APPLY_REVIEW: ApplyReviewTicket = {
    repo: PILOT,
    number: issueNumber(43),
    title: "Apply the review on the draft pull request for #7",
    pullRequest: {
      kind: "apply-review",
      url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
    },
  };

  it("closes the apply-review ticket in its own repo, with the comment", async (t) => {
    const gh = await recordingGh(t, ": ");

    await ghIssueTracker().closeApplyReviewTicket(
      APPLY_REVIEW,
      "Nothing to apply.\n\nThe pull request is ready for review.",
    );

    const close = callWith(await gh.calls(), "issue", "close");
    assert.ok(close, "the ticket should be closed with `gh issue close`");
    assert.equal(valueOf(close, "--repo"), PILOT);
    assert.ok(close.includes("43"));
    assert.equal(
      valueOf(close, "--comment"),
      "Nothing to apply.\n\nThe pull request is ready for review.",
    );
  });
});

describe("ghIssueTracker.closeRebaseTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const REBASE: RebaseTicket = {
    repo: PILOT,
    number: issueNumber(44),
    title: "Rebase the draft pull request for #7",
    pullRequest: {
      kind: "rebase",
      url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
    },
  };

  it("closes the rebase ticket in its own repo, with the comment", async (t) => {
    const gh = await recordingGh(t, ": ");

    await ghIssueTracker().closeRebaseTicket(
      REBASE,
      "Already sits on its base branch.",
    );

    const close = callWith(await gh.calls(), "issue", "close");
    assert.ok(close, "the ticket should be closed with `gh issue close`");
    assert.equal(valueOf(close, "--repo"), PILOT);
    assert.ok(close.includes("44"));
    assert.equal(
      valueOf(close, "--comment"),
      "Already sits on its base branch.",
    );
  });
});

describe("ghIssueTracker.closeBumpTicket", () => {
  it("closes the bump ticket in its own repo, with the comment", async (t) => {
    const PILOT = repoSlug("nadav-alon/pilot");
    const gh = await recordingGh(t, ": ");

    await ghIssueTracker().closeBumpTicket(
      { repo: PILOT, number: issueNumber(44), title: "Bump ui to v2.0.0" },
      "Pinned at v2.0.0.",
    );

    const close = callWith(await gh.calls(), "issue", "close");
    assert.ok(close, "the ticket should be closed with `gh issue close`");
    assert.equal(valueOf(close, "--repo"), PILOT);
    assert.ok(close.includes("44"));
    assert.equal(valueOf(close, "--reason"), "completed");
    assert.equal(valueOf(close, "--comment"), "Pinned at v2.0.0.");
  });
});

describe("ghIssueTracker.createSpecReviewTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  const SUPERTASK: Ticket = {
    repo: PILOT,
    number: issueNumber(40),
    title: "Too big for one run",
  };

  const SPEC_REVIEW_URL = "https://github.com/nadav-alon/pilot/issues/50";
  /** The spec review's database id, which is what the sub-issues endpoint takes. */
  const SPEC_REVIEW_ID = "2159872999";

  /** A tracker where creating, reading back and linking all succeed. */
  const WORKING = [
    `case "$1 $2" in`,
    `  "issue create") echo ${SPEC_REVIEW_URL} ;;`,
    `  "api repos/nadav-alon/pilot/issues/50") echo ${SPEC_REVIEW_ID} ;;`,
    `  *) : ;;`,
    `esac`,
  ].join("\n");

  it("creates it in the supertask's own repo, carrying ready-for-agent, spec-review and size:L", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createSpecReviewTicket(SUPERTASK, "Reviews #40.");

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create, "the spec review should be created with `gh issue create`");
    assert.equal(valueOf(create, "--repo"), PILOT);
    assert.ok(create.includes(READY_FOR_AGENT_LABEL));
    assert.ok(create.includes("spec-review"));
    assert.ok(create.includes("size:L"));
  });

  it("never opens the spec review carrying turboable", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createSpecReviewTicket(SUPERTASK, "Reviews #40.");

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create);
    assert.ok(!create.includes(TURBOABLE_LABEL));
  });

  it("creates every label first, since a project may have none of them", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createSpecReviewTicket(SUPERTASK, "Reviews #40.");

    const calls = await gh.calls();
    const create = callWith(calls, "issue", "create");
    assert.ok(create);
    for (const label of [READY_FOR_AGENT_LABEL, "spec-review", "size:L"]) {
      const labelCreate = callWith(calls, "label", "create", label);
      assert.ok(labelCreate, `${label} should be created`);
      assert.ok(
        calls.indexOf(labelCreate) < calls.indexOf(create),
        `${label} should exist before the spec review that carries it`,
      );
    }
  });

  it("opens the spec review even where every label is already there", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "label create") echo "label already exists" >&2; exit 1 ;;`,
        `  "issue create") echo ${SPEC_REVIEW_URL} ;;`,
        `  "api repos/nadav-alon/pilot/issues/50") echo ${SPEC_REVIEW_ID} ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    const specReview = await ghIssueTracker().createSpecReviewTicket(
      SUPERTASK,
      "Reviews #40.",
    );

    assert.equal(specReview.number, 50);
  });

  it("carries the body its caller composed, unchanged", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createSpecReviewTicket(
      SUPERTASK,
      "Reviews #40 and its sub-issues #41, #42.",
    );

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create);
    assert.equal(
      valueOf(create, "--body"),
      "Reviews #40 and its sub-issues #41, #42.",
    );
  });

  it("names the supertask it reviews", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createSpecReviewTicket(SUPERTASK, "Reviews #40.");

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create);
    assert.match(valueOf(create, "--title") ?? "", /#40/);
  });

  it("answers with the spec review it opened, bound to no pull request", async (t) => {
    await recordingGh(t, WORKING);

    const specReview = await ghIssueTracker().createSpecReviewTicket(
      SUPERTASK,
      "Reviews #40.",
    );

    assert.equal(specReview.repo, PILOT);
    assert.equal(specReview.number, 50);
    assert.match(specReview.title, /#40/);
    assert.equal(isSpecReviewTicket(specReview), true);
  });

  it("hangs it off the supertask with the tracker's own sub-issue relationship", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createSpecReviewTicket(SUPERTASK, "Reviews #40.");

    const link = callWith(await gh.calls(), "api", "--method", "POST");
    assert.ok(link, "the spec review should be linked as a sub-issue");
    assert.ok(link.includes("repos/nadav-alon/pilot/issues/40/sub_issues"));
    assert.equal(valueOf(link, "-F"), `sub_issue_id=${SPEC_REVIEW_ID}`);
  });

  it("falls back to a parent reference in its body where sub-issues are unavailable", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${SPEC_REVIEW_URL} ;;`,
        `  "api repos/nadav-alon/pilot/issues/50") echo ${SPEC_REVIEW_ID} ;;`,
        `  "api --method") echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    const specReview = await ghIssueTracker().createSpecReviewTicket(
      SUPERTASK,
      "Reviews #40.",
    );

    const edit = callWith(await gh.calls(), "issue", "edit");
    assert.ok(edit, "the spec review's body should carry the reference instead");
    assert.equal(valueOf(edit, "--repo"), PILOT);
    const body = valueOf(edit, "--body") ?? "";
    assert.match(body, /^Part of #40\./);
    assert.match(body, /Reviews #40\.$/);
    assert.equal(specReview.number, 50);
  });

  it("says so when linking fails after the spec review was opened", async (t) => {
    await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo ${SPEC_REVIEW_URL} ;;`,
        `  *) echo "denied" >&2; exit 1 ;;`,
        `esac`,
      ].join("\n"),
    );

    await assert.rejects(
      ghIssueTracker().createSpecReviewTicket(SUPERTASK, "Reviews #40."),
      /Opened #50 in nadav-alon\/pilot .* could not link it to #40/s,
    );
  });
});

describe("ghIssueTracker.linkSpecReviewTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  const SUPERTASK: Ticket = {
    repo: PILOT,
    number: issueNumber(40),
    title: "Too big for one run",
  };

  const SPEC_REVIEW: Ticket = {
    repo: PILOT,
    number: issueNumber(50),
    title: "Spec review for #40",
    specReview: true,
  };

  /** The spec review's database id, which is what the sub-issues endpoint takes. */
  const SPEC_REVIEW_ID = "2159872999";

  const WORKING = [
    `case "$1 $2" in`,
    `  "api repos/nadav-alon/pilot/issues/50") echo ${SPEC_REVIEW_ID} ;;`,
    `  *) : ;;`,
    `esac`,
  ].join("\n");

  it("hangs the existing spec review off the supertask with the tracker's own sub-issue relationship", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().linkSpecReviewTicket(SPEC_REVIEW, SUPERTASK, async () => "Reviews #40.");

    const link = callWith(await gh.calls(), "api", "--method", "POST");
    assert.ok(link, "the spec review should be linked as a sub-issue");
    assert.ok(link.includes("repos/nadav-alon/pilot/issues/40/sub_issues"));
    assert.equal(valueOf(link, "-F"), `sub_issue_id=${SPEC_REVIEW_ID}`);
  });

  it("never creates a new issue — only links the one it was given", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().linkSpecReviewTicket(SPEC_REVIEW, SUPERTASK, async () => "Reviews #40.");

    const create = callWith(await gh.calls(), "issue", "create");
    assert.equal(create, undefined);
  });

  it("never calls body where the tracker's own sub-issue relationship links it", async (t) => {
    await recordingGh(t, WORKING);
    let called = false;

    await ghIssueTracker().linkSpecReviewTicket(SPEC_REVIEW, SUPERTASK, async () => {
      called = true;
      return "Reviews #40.";
    });

    assert.equal(called, false);
  });

  it("falls back to a parent reference in its body where sub-issues are unavailable", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "api repos/nadav-alon/pilot/issues/50") echo ${SPEC_REVIEW_ID} ;;`,
        `  "api --method") echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    await ghIssueTracker().linkSpecReviewTicket(SPEC_REVIEW, SUPERTASK, async () => "Reviews #40.");

    const edit = callWith(await gh.calls(), "issue", "edit");
    assert.ok(edit, "the spec review's body should carry the reference instead");
    assert.equal(valueOf(edit, "--repo"), PILOT);
    const body = valueOf(edit, "--body") ?? "";
    assert.match(body, /^Part of #40\./);
    assert.match(body, /Reviews #40\.$/);
  });

  it("names the parent's own repo in the fallback reference where it differs from the child's", async (t) => {
    const otherSupertask: Ticket = {
      repo: repoSlug("nadav-alon/other"),
      number: issueNumber(40),
      title: "Too big for one run, elsewhere",
    };
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "api repos/nadav-alon/pilot/issues/50") echo ${SPEC_REVIEW_ID} ;;`,
        `  "api --method") echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    await ghIssueTracker().linkSpecReviewTicket(
      SPEC_REVIEW,
      otherSupertask,
      async () => "Reviews nadav-alon/other#40.",
    );

    const edit = callWith(await gh.calls(), "issue", "edit");
    assert.ok(edit, "the spec review's body should carry the reference instead");
    // The edit still targets the child's own repo — only the reference
    // inside the body names the parent's.
    assert.equal(valueOf(edit, "--repo"), PILOT);
    const body = valueOf(edit, "--body") ?? "";
    assert.match(body, /^Part of nadav-alon\/other#40\./);
  });

  it("writes the bare fallback form where the parent's repo differs from the child's only in case", async (t) => {
    const differentlyCasedSupertask: Ticket = {
      repo: repoSlug("Nadav-Alon/Pilot"),
      number: issueNumber(40),
      title: "Too big for one run",
    };
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "api repos/nadav-alon/pilot/issues/50") echo ${SPEC_REVIEW_ID} ;;`,
        `  "api --method") echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    await ghIssueTracker().linkSpecReviewTicket(
      SPEC_REVIEW,
      differentlyCasedSupertask,
      async () => "Reviews #40.",
    );

    const edit = callWith(await gh.calls(), "issue", "edit");
    const body = valueOf(edit, "--body") ?? "";
    assert.match(body, /^Part of #40\./);
  });

  it("says so, naming both tickets, when linking fails", async (t) => {
    await recordingGh(
      t,
      [`case "$1 $2" in`, `  *) echo "denied" >&2; exit 1 ;;`, `esac`].join("\n"),
    );

    await assert.rejects(
      ghIssueTracker().linkSpecReviewTicket(SPEC_REVIEW, SUPERTASK, async () => "Reviews #40."),
      /#50 in nadav-alon\/pilot is already a spec review for #40, but could not link it to #40/,
    );
  });
});

describe("ghIssueTracker.listSubIssues", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  const SUPERTASK: Ticket = {
    repo: PILOT,
    number: issueNumber(40),
    title: "Too big for one run",
  };

  interface RawSubIssue {
    number: number;
    title: string;
    body?: string;
    state: string;
    labels?: string[];
    repository_url?: string;
  }

  /**
   * A fake `gh` body answering as `--paginate --jq '.[] | {...}'` does: one
   * JSON object per line, not a single array — see `subIssuesIn`. Defaults
   * `repository_url` to the supertask's own repo, since most sub-issues live
   * beside their parent; a test of the cross-repo case names its own.
   */
  function subIssues(entries: RawSubIssue[]): string {
    if (entries.length === 0) {
      return ":";
    }
    const lines = entries
      .map((entry) =>
        JSON.stringify({
          body: "",
          labels: [],
          repository_url: `https://api.github.com/repos/${PILOT}`,
          ...entry,
        }),
      )
      .map((line) => `'${line}'`)
      .join(" ");
    return `printf '%s\\n' ${lines}`;
  }

  it("lists a sub-issue's number and title", async (t) => {
    await recordingGh(
      t,
      subIssues([{ number: 41, title: "Part one", state: "open" }]),
    );

    const listed = await ghIssueTracker().listSubIssues(SUPERTASK);

    assert.deepEqual(listed, [
      { ticket: { repo: PILOT, number: 41, title: "Part one" }, closed: false },
    ]);
  });

  it("reads a closed sub-issue as closed", async (t) => {
    await recordingGh(
      t,
      subIssues([{ number: 41, title: "Part one", state: "closed" }]),
    );

    const listed = await ghIssueTracker().listSubIssues(SUPERTASK);

    assert.equal(listed[0]?.closed, true);
  });

  it("reads a sub-issue's own repo where it differs from the supertask's", async (t) => {
    await recordingGh(
      t,
      subIssues([
        {
          number: 41,
          title: "Part one",
          state: "open",
          repository_url: "https://api.github.com/repos/nadav-alon/other",
        },
      ]),
    );

    const listed = await ghIssueTracker().listSubIssues(SUPERTASK);

    assert.equal(listed[0]?.ticket.repo, "nadav-alon/other");
  });

  it("keeps the supertask's own casing for a same-repo sub-issue, even where repository_url's canonical casing differs", async (t) => {
    await recordingGh(
      t,
      subIssues([
        {
          number: 41,
          title: "Part one",
          state: "open",
          repository_url: "https://api.github.com/repos/Nadav-Alon/Pilot",
        },
      ]),
    );

    const listed = await ghIssueTracker().listSubIssues(SUPERTASK);

    assert.equal(listed[0]?.ticket.repo, PILOT);
  });

  it("throws naming the answer where a sub-issue's repository_url is not shaped like one", async (t) => {
    await recordingGh(
      t,
      subIssues([
        { number: 41, title: "Part one", state: "open", repository_url: "not a url" },
      ]),
    );

    await assert.rejects(
      ghIssueTracker().listSubIssues(SUPERTASK),
      /sub-issue 1.*"repository_url" was not shaped like/,
    );
  });

  it("reads a sub-issue carrying the spec review label as a spec review", async (t) => {
    await recordingGh(
      t,
      subIssues([
        { number: 41, title: "Spec review for #40", state: "closed", labels: ["spec-review"] },
      ]),
    );

    const listed = await ghIssueTracker().listSubIssues(SUPERTASK);

    assert.equal(isSpecReviewTicket(listed[0]!.ticket), true);
  });

  it("lists no sub-issues where the supertask has none", async (t) => {
    await recordingGh(t, subIssues([]));

    const listed = await ghIssueTracker().listSubIssues(SUPERTASK);

    assert.deepEqual(listed, []);
  });

  it("asks the sub-issues endpoint of the supertask it was given", async (t) => {
    const gh = await recordingGh(t, subIssues([]));

    await ghIssueTracker().listSubIssues(SUPERTASK);

    const [call] = await gh.calls();
    assert.deepEqual(call?.slice(0, 2), [
      "api",
      "repos/nadav-alon/pilot/issues/40/sub_issues",
    ]);
  });

  it("throws naming the malformed entry when gh answers with something outside the declared shape", async (t) => {
    await recordingGh(t, `echo '{"title": "Part one", "body": "", "state": "open", "labels": []}'`);

    await assert.rejects(
      ghIssueTracker().listSubIssues(SUPERTASK),
      /sub-issue 1.*"number" must be a number/,
    );
  });

  it("throws naming the answer when a sub-issue's state is neither open nor closed", async (t) => {
    await recordingGh(
      t,
      `echo '{"number": 41, "title": "Part one", "body": "", "state": "draft", "labels": [], "repository_url": "https://api.github.com/repos/nadav-alon/pilot"}'`,
    );

    await assert.rejects(
      ghIssueTracker().listSubIssues(SUPERTASK),
      /"state" was neither "open" nor "closed": "draft"/,
    );
  });
});

describe("ghIssueTracker.wasTurboableAt", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const TICKET: Ticket = { repo: PILOT, number: issueNumber(40), title: "Some ticket" };
  const OTHER_TICKET: Ticket = { repo: PILOT, number: issueNumber(41), title: "Another ticket" };

  interface RawEvent {
    event: string;
    label: string;
    created_at: string;
  }

  /**
   * A fake `gh` body answering as `--paginate --jq '.[] | select(...) |
   * {event, label, created_at}'` does: one JSON object per line, not a
   * single array — see `timeline`'s own reader, `labelTimelineEventsIn`.
   */
  function timeline(entries: RawEvent[]): string {
    if (entries.length === 0) {
      return ":";
    }
    const lines = entries
      .map((entry) => JSON.stringify(entry))
      .map((line) => `'${line}'`)
      .join(" ");
    return `printf '%s\\n' ${lines}`;
  }

  it("refuses, never labeled, where the ticket's timeline carries no turboable event", async (t) => {
    await recordingGh(t, timeline([]));

    assert.deepEqual(
      await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-02T00:00:00Z"), [], []),
      { consented: false, reason: "never-labeled" },
    );
  });

  it("grants consent once turboable was labelled, at and after that instant", async (t) => {
    await recordingGh(
      t,
      timeline([
        { event: "labeled", label: TURBOABLE_LABEL, created_at: "2026-01-01T00:00:00Z" },
      ]),
    );

    assert.deepEqual(
      await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-01T00:00:00Z"), [], []),
      { consented: true },
    );
    assert.deepEqual(
      await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-02T00:00:00Z"), [], []),
      { consented: true },
    );
  });

  it("grants consent once turboable was removed and re-labelled before the instant", async (t) => {
    await recordingGh(
      t,
      timeline([
        { event: "labeled", label: TURBOABLE_LABEL, created_at: "2026-01-01T00:00:00Z" },
        { event: "unlabeled", label: TURBOABLE_LABEL, created_at: "2026-01-02T00:00:00Z" },
        { event: "labeled", label: TURBOABLE_LABEL, created_at: "2026-01-03T00:00:00Z" },
      ]),
    );

    assert.deepEqual(
      await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-04T00:00:00Z"), [], []),
      { consented: true },
    );
  });

  it("refuses, not labeled in time, for a turboable label added after the instant", async (t) => {
    await recordingGh(
      t,
      timeline([
        { event: "labeled", label: TURBOABLE_LABEL, created_at: "2026-01-03T00:00:00Z" },
      ]),
    );

    assert.deepEqual(
      await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-02T00:00:00Z"), [], []),
      { consented: false, reason: "not-labeled-in-time" },
    );
  });

  it("refuses, not labeled in time, once turboable was added and then removed again before the instant", async (t) => {
    await recordingGh(
      t,
      timeline([
        { event: "labeled", label: TURBOABLE_LABEL, created_at: "2026-01-01T00:00:00Z" },
        { event: "unlabeled", label: TURBOABLE_LABEL, created_at: "2026-01-02T00:00:00Z" },
      ]),
    );

    assert.deepEqual(
      await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-03T00:00:00Z"), [], []),
      { consented: false, reason: "not-labeled-in-time" },
    );
  });

  it("ignores timeline events for other labels", async (t) => {
    await recordingGh(
      t,
      timeline([
        { event: "labeled", label: READY_FOR_AGENT_LABEL, created_at: "2026-01-01T00:00:00Z" },
      ]),
    );

    assert.deepEqual(
      await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-02T00:00:00Z"), [], []),
      { consented: false, reason: "never-labeled" },
    );
  });

  it("asks the paginated timeline endpoint of the ticket it was given", async (t) => {
    const gh = await recordingGh(t, timeline([]));

    await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-02T00:00:00Z"), [], []);

    const [call] = await gh.calls();
    assert.deepEqual(call?.slice(0, 2), [
      "api",
      "repos/nadav-alon/pilot/issues/40/timeline",
    ]);
    assert.ok(call?.includes("--paginate"), "should paginate the timeline read");
  });

  it("throws naming the malformed entry when gh answers with something outside the declared shape", async (t) => {
    await recordingGh(
      t,
      `echo '{"label": "${TURBOABLE_LABEL}", "created_at": "2026-01-01T00:00:00Z"}'`,
    );

    await assert.rejects(
      ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-02T00:00:00Z"), [], []),
      /event 1.*"event" must be a string/,
    );
  });

  it("throws naming the answer when an event's created_at is not a valid timestamp", async (t) => {
    await recordingGh(
      t,
      `echo '{"event": "labeled", "label": "${TURBOABLE_LABEL}", "created_at": "not-a-date"}'`,
    );

    await assert.rejects(
      ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-02T00:00:00Z"), [], []),
      /"created_at" was not a valid timestamp: "not-a-date"/,
    );
  });

  it("refuses, inside a run span, where the grant falls inside another ticket's run span", async (t) => {
    await recordingGh(
      t,
      timeline([
        { event: "labeled", label: TURBOABLE_LABEL, created_at: "2026-01-02T00:00:00Z" },
      ]),
    );

    const spans: RunSpan[] = [
      {
        repo: OTHER_TICKET.repo,
        number: OTHER_TICKET.number,
        startedAt: new Date("2026-01-01T00:00:00Z"),
        endedAt: new Date("2026-01-03T00:00:00Z"),
      },
    ];
    assert.deepEqual(
      await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-04T00:00:00Z"), spans, []),
      { consented: false, reason: "inside-run-span" },
    );
  });

  it("grants consent where every span given leaves the grant uncovered", async (t) => {
    await recordingGh(
      t,
      timeline([
        { event: "labeled", label: TURBOABLE_LABEL, created_at: "2026-01-01T00:00:00Z" },
      ]),
    );

    const spans: RunSpan[] = [
      {
        repo: OTHER_TICKET.repo,
        number: OTHER_TICKET.number,
        startedAt: new Date("2026-01-02T00:00:00Z"),
        endedAt: new Date("2026-01-03T00:00:00Z"),
      },
    ];
    assert.deepEqual(
      await ghIssueTracker().wasTurboableAt(TICKET, new Date("2026-01-04T00:00:00Z"), spans, []),
      { consented: true },
    );
  });
});

describe("ghIssueTracker.listOpenDiscoveredTickets", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  const TARGET: Ticket = {
    repo: PILOT,
    number: issueNumber(7),
    title: "Add the thing",
  };

  it("lists, by number and title, the open issues whose body names the ticket as discovered while working", async (t) => {
    const answer = JSON.stringify([
      { number: 12, title: "Add the email check", body: "Missing.\n\nDiscovered while working #7." },
      { number: 13, title: "Some other ticket", body: "Nope.\n\nDiscovered while working #70." },
      { number: 14, title: "Mentions it", body: "Unlike #7, this needs more." },
    ]);
    await recordingGh(t, `printf '%s' '${answer}'`);

    const listed = await ghIssueTracker().listOpenDiscoveredTickets(TARGET);

    assert.deepEqual(listed, [{ number: 12, title: "Add the email check" }]);
  });

  it("lists none where no issue was discovered against the ticket", async (t) => {
    await recordingGh(t, `echo '[]'`);

    assert.deepEqual(await ghIssueTracker().listOpenDiscoveredTickets(TARGET), []);
  });

  it("asks for the open issues of the ticket's own repo", async (t) => {
    const gh = await recordingGh(t, `echo '[]'`);

    await ghIssueTracker().listOpenDiscoveredTickets(TARGET);

    const [call] = await gh.calls();
    assert.deepEqual(call?.slice(0, 6), [
      "issue",
      "list",
      "--repo",
      "nadav-alon/pilot",
      "--state",
      "open",
    ]);
  });
});

describe("ghIssueTracker.labelTurboable", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const TICKET = { repo: PILOT, number: issueNumber(7) };

  it("creates the label first, since a project may never have had it, then adds it", async (t) => {
    const gh = await recordingGh(t, ":");

    await ghIssueTracker().labelTurboable(TICKET);

    const calls = await gh.calls();
    const create = callWith(calls, "label", "create");
    assert.ok(create, "the label should be created");
    assert.ok(create.includes(TURBOABLE_LABEL));
    assert.equal(valueOf(create, "--repo"), PILOT);
    const edit = callWith(calls, "issue", "edit");
    assert.ok(edit, "the label should be added with `gh issue edit`");
    assert.equal(valueOf(edit, "--add-label"), TURBOABLE_LABEL);
    assert.equal(valueOf(edit, "--repo"), PILOT);
    assert.ok(edit.includes("7"));
    assert.ok(calls.indexOf(create) < calls.indexOf(edit), "the label should exist before it is added");
  });

  it("adds the label even where creating it fails because it already exists", async (t) => {
    const gh = await recordingGh(t, `[ "$1 $2" = "label create" ] && exit 1 || :`);

    await ghIssueTracker().labelTurboable(TICKET);

    assert.ok(callWith(await gh.calls(), "issue", "edit"));
  });
});

describe("ghIssueTracker.isWaitingOnDeveloper", () => {
  const TICKET = { repo: repoSlug("nadav-alon/pilot"), number: issueNumber(7) };

  it("reads the state and labels of the ticket and answers what gh computes from them", async (t) => {
    const gh = await recordingGh(t, `case "$1 $2" in "issue view") echo true ;; esac`);

    assert.equal(await ghIssueTracker().isWaitingOnDeveloper(TICKET), true);

    const view = callWith(await gh.calls(), "issue", "view", "7");
    assert.equal(valueOf(view, "--repo"), TICKET.repo);
    assert.equal(valueOf(view, "--json"), "state,labels");
    assert.match(valueOf(view, "--jq") ?? "", /OPEN.*ready-for-human/);
  });

  it("answers false when gh says the ticket does not wait", async (t) => {
    await recordingGh(t, `case "$1 $2" in "issue view") echo false ;; esac`);

    assert.equal(await ghIssueTracker().isWaitingOnDeveloper(TICKET), false);
  });

  it("answers false for a ticket that does not exist", async (t) => {
    await recordingGh(
      t,
      `case "$1 $2" in "issue view") echo "Could not resolve to an issue or pull request with the number of 7." >&2; exit 1 ;; esac`,
    );

    assert.equal(await ghIssueTracker().isWaitingOnDeveloper(TICKET), false);
  });

  it("raises a read failure that is not a not-found", async (t) => {
    await recordingGh(t, `case "$1 $2" in "issue view") echo "rate limited" >&2; exit 1 ;; esac`);

    await assert.rejects(ghIssueTracker().isWaitingOnDeveloper(TICKET), /rate limited/);
  });
});

describe("ghIssueTracker.createApplyReviewTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const TICKET: Ticket = { repo: PILOT, number: issueNumber(7), title: "Add the thing" };
  const PULL_REQUEST = pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12");
  const APPLY_URL = "https://github.com/nadav-alon/pilot/issues/42";
  const WORKING = [
    `case "$1 $2" in`,
    `  "issue create") echo ${APPLY_URL} ;;`,
    `  "api repos/nadav-alon/pilot/issues/42") echo 2159872455 ;;`,
    `  *) : ;;`,
    `esac`,
  ].join("\n");

  it("opens the ticket the /apply-review workflow would, carrying ready-for-agent and never turboable", async (t) => {
    const gh = await recordingGh(t, WORKING);

    const applyReview = await ghIssueTracker().createApplyReviewTicket(TICKET, PULL_REQUEST);

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create);
    assert.equal(valueOf(create, "--repo"), PILOT);
    assert.equal(valueOf(create, "--label"), READY_FOR_AGENT_LABEL);
    assert.ok(!create.includes(TURBOABLE_LABEL));
    assert.equal(valueOf(create, "--title"), "Apply the review on #12");
    assert.equal(
      valueOf(create, "--body"),
      `Apply the review on ${PULL_REQUEST}, the draft pull request opened for #7.`,
    );
    assert.equal(applyReview.number, 42);
    assert.deepEqual(applyReview.pullRequest, { kind: "apply-review", url: PULL_REQUEST });
  });

  it("hangs it off the ticket with the tracker's own sub-issue relationship", async (t) => {
    const gh = await recordingGh(t, WORKING);

    await ghIssueTracker().createApplyReviewTicket(TICKET, PULL_REQUEST);

    const link = callWith(await gh.calls(), "api", "--method", "POST");
    assert.ok(link?.includes("repos/nadav-alon/pilot/issues/7/sub_issues"));
  });
});

describe("ghIssueTracker.createBumpTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const CREATED_URL = "https://github.com/nadav-alon/pilot/issues/43";

  it("opens the issue in the repo carrying ready-for-agent, turboable and enhancement", async (t) => {
    const gh = await recordingGh(t, `[ "$1 $2" = "issue create" ] && echo ${CREATED_URL}`);

    const ticket = await ghIssueTracker().createBumpTicket(PILOT, { title: "Bump ui to v2.0.0", body: "Please." });

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create, "the ticket should be created with `gh issue create`");
    assert.equal(valueOf(create, "--repo"), PILOT);
    assert.equal(valueOf(create, "--title"), "Bump ui to v2.0.0");
    assert.equal(valueOf(create, "--body"), "Please.");
    assert.ok(create.includes(READY_FOR_AGENT_LABEL));
    assert.ok(create.includes(TURBOABLE_LABEL));
    assert.ok(create.includes("enhancement"));
    assert.deepEqual(ticket, { repo: PILOT, number: issueNumber(43), title: "Bump ui to v2.0.0" });
  });
});

describe("ghIssueTracker.rewriteTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("edits only the title and body of the issue", async (t) => {
    const gh = await recordingGh(t, "");

    await ghIssueTracker().rewriteTicket(
      { repo: PILOT, number: issueNumber(7) },
      { title: "Bump ui to v3.0.0", body: "Newer." },
    );

    const edit = callWith(await gh.calls(), "issue", "edit");
    assert.ok(edit, "the ticket should be edited");
    assert.ok(edit.includes("7"));
    assert.equal(valueOf(edit, "--repo"), PILOT);
    assert.equal(valueOf(edit, "--title"), "Bump ui to v3.0.0");
    assert.equal(valueOf(edit, "--body"), "Newer.");
    assert.ok(!edit.includes("--add-label") && !edit.includes("--remove-label"));
  });
});

describe("ghIssueTracker.createUxScriptTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("opens the fixed-title ticket carrying ready-for-agent, turboable, size:M and enhancement, its body naming the scenario and the emulators", async (t) => {
    const gh = await recordingGh(
      t,
      [
        `case "$1 $2" in`,
        `  "issue create") echo https://github.com/nadav-alon/pilot/issues/43 ;;`,
        `  *) : ;;`,
        `esac`,
      ].join("\n"),
    );

    const ticket = await ghIssueTracker().createUxScriptTicket(PILOT);

    assert.deepEqual(ticket, { repo: PILOT, number: issueNumber(43), title: UX_SCRIPT_TICKET_TITLE });
    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create, "the ticket should be created with `gh issue create`");
    assert.equal(valueOf(create, "--repo"), PILOT);
    assert.equal(valueOf(create, "--title"), UX_SCRIPT_TICKET_TITLE);
    for (const label of [READY_FOR_AGENT_LABEL, TURBOABLE_LABEL, "size:M", ENHANCEMENT_LABEL]) {
      assert.ok(create.includes(label), `the ticket should carry ${label}`);
    }
    const body = valueOf(create, "--body") ?? "";
    assert.match(body, /owner-with-items/);
    assert.match(body, /emulators/);
  });
});

describe("ghIssueTracker.listUiReviewTickets", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  const listing = (issues: unknown[]) => `echo '${JSON.stringify(issues)}'`;

  it("lists open and closed reviews of a kind, with when each closed", async (t) => {
    const gh = await recordingGh(
      t,
      listing([
        { number: 5, title: "Review", body: "", labels: [{ name: "ux-review" }], state: "OPEN", createdAt: "2026-10-30T09:00:00Z", closedAt: "0001-01-01T00:00:00Z" },
        { number: 3, title: "Earlier", body: "", labels: [{ name: "ux-review" }], state: "CLOSED", createdAt: "2026-10-01T08:00:00Z", closedAt: "2026-11-01T10:00:00Z" },
      ]),
    );

    const reviews = await ghIssueTracker().listUiReviewTickets(PILOT, "ux-review");

    assert.deepEqual(reviews, [
      {
        ticket: { repo: PILOT, number: 5, title: "Review", uxReview: true },
        createdAt: new Date("2026-10-30T09:00:00Z"),
      },
      {
        ticket: { repo: PILOT, number: 3, title: "Earlier", uxReview: true },
        createdAt: new Date("2026-10-01T08:00:00Z"),
        closedAt: new Date("2026-11-01T10:00:00Z"),
      },
    ]);
    const call = (await gh.calls())[0] ?? [];
    assert.ok(call.includes("all"));
    assert.equal(call[call.indexOf("--label") + 1], "ux-review");
  });

  it("refuses a closed review that reports no date", async (t) => {
    await recordingGh(
      t,
      listing([{ number: 3, title: "x", body: "", labels: [], state: "CLOSED", createdAt: "2026-10-01T08:00:00Z", closedAt: "nope" }]),
    );

    await assert.rejects(ghIssueTracker().listUiReviewTickets(PILOT, "design-review"), /closedAt/);
  });

  it("refuses a review that reports no creation date", async (t) => {
    await recordingGh(
      t,
      listing([{ number: 3, title: "x", body: "", labels: [], state: "OPEN", createdAt: "nope", closedAt: "0001-01-01T00:00:00Z" }]),
    );

    await assert.rejects(ghIssueTracker().listUiReviewTickets(PILOT, "design-review"), /createdAt/);
  });
});

describe("ghIssueTracker.listRecentlyClosedIssues", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const SINCE = new Date("2026-12-02T00:00:00.000Z");

  it("lists the closed issues since an instant, with labels, same-repo parent and close time", async (t) => {
    const gh = await recordingGh(
      t,
      `echo '${JSON.stringify([
        {
          number: 7,
          title: "Done",
          body: "",
          blockedBy: { nodes: [] },
          parent: { number: 2, url: "https://github.com/nadav-alon/pilot/issues/2" },
          labels: [{ name: "size:S" }],
          closedAt: "2026-12-08T10:00:00Z",
        },
        {
          number: 6,
          title: "Elsewhere",
          body: "",
          blockedBy: { nodes: [] },
          parent: { number: 9, url: "https://github.com/other/repo/issues/9" },
          labels: [],
          closedAt: "2026-12-05T10:00:00Z",
        },
      ])}'`,
    );

    const { issues: closed, truncated } = await ghIssueTracker().listRecentlyClosedIssues(PILOT, SINCE);

    assert.equal(truncated, false);
    assert.deepEqual(closed, [
      {
        ticket: { repo: PILOT, number: 7, title: "Done", sizeLabel: { kind: "declared", size: "S" } },
        labels: ["size:S"],
        parent: 2,
        closedAt: new Date("2026-12-08T10:00:00Z"),
      },
      {
        ticket: { repo: PILOT, number: 6, title: "Elsewhere" },
        labels: [],
        closedAt: new Date("2026-12-05T10:00:00Z"),
      },
    ]);
    const call = (await gh.calls())[0] ?? [];
    assert.equal(call[call.indexOf("--state") + 1], "closed");
    assert.equal(call[call.indexOf("--search") + 1], "closed:>=2026-12-02T00:00:00.000Z sort:closed-desc");
  });

  it("keeps 200 and reports truncation when a 201st closed issue comes back", async (t) => {
    const closedIssue = (number: number) => ({
      number,
      title: "x",
      body: "",
      blockedBy: { nodes: [] },
      parent: null,
      labels: [],
      closedAt: "2026-12-08T10:00:00Z",
    });
    const many = (count: number) => Array.from({ length: count }, (_, index) => closedIssue(index + 1));
    const gh = await recordingGh(t, `echo '${JSON.stringify(many(201))}'`);

    const cut = await ghIssueTracker().listRecentlyClosedIssues(PILOT, SINCE);

    assert.equal(cut.issues.length, 200);
    assert.equal(cut.truncated, true);
    const call = (await gh.calls())[0] ?? [];
    assert.equal(call[call.indexOf("--limit") + 1], "201");

    await recordingGh(t, `echo '${JSON.stringify(many(200))}'`);
    const whole = await ghIssueTracker().listRecentlyClosedIssues(PILOT, SINCE);
    assert.equal(whole.issues.length, 200);
    assert.equal(whole.truncated, false);
  });

  it("refuses an issue that reports no close date", async (t) => {
    await recordingGh(
      t,
      `echo '${JSON.stringify([{ number: 3, title: "x", body: "", blockedBy: { nodes: [] }, parent: null, labels: [], closedAt: "nope" }])}'`,
    );

    await assert.rejects(ghIssueTracker().listRecentlyClosedIssues(PILOT, SINCE), /closedAt/);
  });

  it("refuses an issue with no closedAt at all", async (t) => {
    await recordingGh(
      t,
      `echo '${JSON.stringify([{ number: 3, title: "x", body: "", blockedBy: { nodes: [] }, parent: null, labels: [] }])}'`,
    );

    await assert.rejects(ghIssueTracker().listRecentlyClosedIssues(PILOT, SINCE), /closedAt/);
  });
});

describe("ghIssueTracker.listClosedForAnnouncement", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const SINCE = new Date("2026-11-11T00:00:00.000Z");
  const issue = (fields: Record<string, unknown>) => ({
    number: 7,
    title: "Done",
    body: "The body",
    blockedBy: { nodes: [] },
    parent: null,
    labels: [{ name: "enhancement" }],
    closedAt: "2026-12-08T10:00:00Z",
    stateReason: "COMPLETED",
    comments: [],
    ...fields,
  });

  it("lists the issues closed as completed, marking the announced and the announceable", async (t) => {
    const gh = await recordingGh(
      t,
      `echo '${JSON.stringify([
        issue({}),
        issue({ number: 8, comments: [{ body: "📣 Announcement" }] }),
        issue({ number: 9, stateReason: "NOT_PLANNED" }),
        issue({ number: 10, parent: { number: 2, url: "https://github.com/nadav-alon/pilot/issues/2" } }),
        issue({ number: 11, labels: [{ name: "supertask" }] }),
      ])}'`,
    );

    const { candidates, truncated } = await ghIssueTracker().listClosedForAnnouncement(PILOT, SINCE);
    assert.equal(truncated, false);

    assert.deepEqual(
      candidates.map(({ ticket, announced }) => [ticket.number, announced, ticket.announceable, ticket.supertask]),
      [
        [7, false, true, undefined],
        [8, true, true, undefined],
        [10, false, undefined, undefined],
        [11, false, undefined, true],
      ],
    );
    assert.equal(candidates[0]?.body, "The body");
    assert.deepEqual(candidates[0]?.closedAt, new Date("2026-12-08T10:00:00Z"));
    const call = (await gh.calls())[0] ?? [];
    assert.equal(call[call.indexOf("--state") + 1], "closed");
    assert.equal(call[call.indexOf("--search") + 1], "closed:>=2026-11-11T00:00:00.000Z reason:completed sort:closed-asc");
  });
});

describe("ghIssueTracker.createFindingTicket and closeFiledReviewTicket", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const UI = repoSlug("nadav-alon/household-ui");
  const REVIEW: Ticket = { repo: PILOT, number: issueNumber(9), title: "UX review" };

  it("opens the finding in the repo it belongs in, needs-triage, naming the review", async (t) => {
    const gh = await recordingGh(t, `case "$1 $2" in "issue create") echo https://github.com/nadav-alon/household-ui/issues/5 ;; esac`);

    const opened = await ghIssueTracker().createFindingTicket(UI, REVIEW, { title: "Token off", body: "- Screen: /" });

    const create = callWith(await gh.calls(), "issue", "create");
    assert.ok(create);
    assert.equal(valueOf(create, "--repo"), UI);
    assert.ok(create.includes(NEEDS_TRIAGE_LABEL));
    assert.ok(!create.includes(READY_FOR_AGENT_LABEL));
    assert.equal(valueOf(create, "--body"), `- Screen: /\n\nFound by review ${PILOT}#9.`);
    assert.equal(opened.number, issueNumber(5));
  });

  it("creates a finding's own label and opens it carrying that label beside the usual ones", async (t) => {
    const gh = await recordingGh(t, `case "$1 $2" in "issue create") echo https://github.com/nadav-alon/pilot/issues/5 ;; esac`);

    await ghIssueTracker().createFindingTicket(PILOT, REVIEW, { title: "Token off", body: "- Screen: /", label: "pkg:ui" });

    const calls = await gh.calls();
    const labelCreate = calls.find((call) => call[0] === "label" && call[1] === "create" && call[2] === "pkg:ui");
    assert.ok(labelCreate);
    assert.equal(valueOf(labelCreate, "--repo"), PILOT);
    assert.equal(valueOf(labelCreate, "--description"), "Concerns the ui package of the repo");
    const create = callWith(calls, "issue", "create");
    assert.ok(create);
    const labels = create.flatMap((arg, i) => (create[i - 1] === "--label" ? [arg] : []));
    assert.deepEqual(labels, [NEEDS_TRIAGE_LABEL, ENHANCEMENT_LABEL, "pkg:ui"]);
  });

  it("closes the review as completed with the comment and takes ready-for-agent off it", async (t) => {
    const gh = await recordingGh(t, ": ");

    await ghIssueTracker().closeFiledReviewTicket(REVIEW, "Filed #1.");

    const calls = await gh.calls();
    const close = callWith(calls, "issue", "close");
    assert.ok(close);
    assert.equal(valueOf(close, "--comment"), "Filed #1.");
    assert.equal(valueOf(close, "--reason"), "completed");
    assert.equal(valueOf(callWith(calls, "issue", "edit") ?? [], "--remove-label"), READY_FOR_AGENT_LABEL);
  });
});

describe("ghIssueTracker.hasDeveloperDecisionSince", () => {
  const TICKET = { repo: repoSlug("nadav-alon/pilot"), number: issueNumber(7) };
  const SINCE = new Date("2026-12-10T09:00:00.000Z");

  it("asks only for decision comments authored by the repo's owner, since the date", async (t) => {
    const gh = await recordingGh(t, `case "$1 $2" in "issue view") echo true ;; esac`);

    assert.equal(await ghIssueTracker().hasDeveloperDecisionSince(TICKET, SINCE), true);

    const view = callWith(await gh.calls(), "issue", "view", "7");
    assert.equal(valueOf(view, "--repo"), TICKET.repo);
    assert.equal(valueOf(view, "--json"), "comments");
    const jq = valueOf(view, "--jq") ?? "";
    assert.ok(jq.includes('startswith("Decision (developer,")'));
    assert.ok(jq.includes("2026-12-10T09:00:00Z"));
  });

  it("builds a filter that keeps the owner's decision, in any case, and drops the rest", async (t) => {
    const gh = await recordingGh(t, `case "$1 $2" in "issue view") echo true ;; esac`);
    await ghIssueTracker().hasDeveloperDecisionSince(TICKET, SINCE);
    const jq = valueOf(callWith(await gh.calls(), "issue", "view", "7"), "--jq") ?? "";
    const decision = (login: string | null, createdAt = "2026-12-11T09:00:00Z") => ({
      author: login === null ? null : { login },
      body: "Decision (developer, 2026-12-11): go ahead",
      createdAt,
    });
    const run = (comments: unknown[]) =>
      spawnSync("jq", ["-r", jq], { input: JSON.stringify({ comments }), encoding: "utf8" }).stdout.trim();

    assert.equal(run([decision("nadav-alon")]), "true");
    assert.equal(run([decision("Nadav-Alon")]), "true");
    assert.equal(run([decision("someone-else"), decision(null)]), "false");
    assert.equal(run([decision("nadav-alon", "2026-12-09T09:00:00Z")]), "false");
  });

  it("answers false when gh finds none", async (t) => {
    await recordingGh(t, `case "$1 $2" in "issue view") echo false ;; esac`);

    assert.equal(await ghIssueTracker().hasDeveloperDecisionSince(TICKET, SINCE), false);
  });
});

describe("ghIssueTracker.ignoredDecisionAuthorsSince", () => {
  const TICKET = { repo: repoSlug("nadav-alon/pilot"), number: issueNumber(7) };
  const SINCE = new Date("2026-12-10T09:00:00.000Z");

  it("keeps only decision-shaped comments from other accounts since the date, as their logins", async (t) => {
    const gh = await recordingGh(t, `case "$1 $2" in "issue view") echo '[]' ;; esac`);
    assert.deepEqual(await ghIssueTracker().ignoredDecisionAuthorsSince(TICKET, SINCE), []);
    const jq = valueOf(callWith(await gh.calls(), "issue", "view", "7"), "--jq") ?? "";
    const comment = (login: string | null, body = "Decision (developer, 2026-12-11): go", createdAt = "2026-12-11T09:00:00Z") => ({
      author: login === null ? null : { login },
      body,
      createdAt,
    });
    const run = (comments: unknown[]) =>
      spawnSync("jq", ["-c", jq], { input: JSON.stringify({ comments }), encoding: "utf8" }).stdout.trim();

    assert.equal(run([comment("nadav-alon"), comment("Nadav-Alon")]), "[]");
    assert.equal(run([comment("someone-else"), comment(null)]), '["someone-else","ghost"]');
    assert.equal(run([comment("someone-else", "just a note"), comment("x", undefined, "2026-12-09T09:00:00Z")]), "[]");
  });
});

describe("ghIssueTracker.hasAnnouncementComment", () => {
  const TICKET = { repo: repoSlug("nadav-alon/pilot"), number: issueNumber(7) };

  it("reads the ticket's comments and answers what gh computes from them", async (t) => {
    const gh = await recordingGh(t, `case "$1 $2" in "issue view") echo true ;; esac`);

    assert.equal(await ghIssueTracker().hasAnnouncementComment(TICKET), true);

    const view = callWith(await gh.calls(), "issue", "view", "7");
    assert.equal(valueOf(view, "--repo"), TICKET.repo);
    assert.equal(valueOf(view, "--json"), "comments");
    assert.ok((valueOf(view, "--jq") ?? "").includes(`startswith("${ANNOUNCEMENT_MARKER}")`));
  });

  it("answers false when gh says no comment opens with the marker", async (t) => {
    await recordingGh(t, `case "$1 $2" in "issue view") echo false ;; esac`);

    assert.equal(await ghIssueTracker().hasAnnouncementComment(TICKET), false);
  });

  it("raises a read failure, since it says nothing about the ticket", async (t) => {
    await recordingGh(t, `case "$1 $2" in "issue view") echo "rate limited" >&2; exit 1 ;; esac`);

    await assert.rejects(ghIssueTracker().hasAnnouncementComment(TICKET), /rate limited/);
  });
});

/**
 * The shell line a gh stub answers `gh api graphql` with: for each issue the query names as
 * `i<number>: issue(number: <number>)`, its comments from `comments`, none for one not there.
 */
function commentsGraphqlStub(comments: Record<number, string[]>): string {
  const script = `const m = ${JSON.stringify(comments)};
const q = process.argv.find((a) => a.startsWith("query=")) ?? "";
const r = {};
for (const [, n] of q.matchAll(/i(\\d+): issue\\(number: \\d+\\)/g)) r["i" + n] = { comments: { nodes: (m[n] ?? []).map((body) => ({ body })) } };
process.stdout.write(JSON.stringify({ data: { repository: r } }));`;
  return `node -e '${script}' -- "$@"`;
}

describe("ghIssueTracker.listLandedAnnouncements", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const TICKET: Ticket = { repo: PILOT, number: issueNumber(2), title: "Parent" };
  const SINCE = new Date("2026-12-02T00:00:00.000Z");
  const raw = (number: number, stateReason: string, comments: string[]) => ({
    number,
    title: `T${number}`,
    body: "",
    blockedBy: { nodes: [] },
    parent: null,
    labels: [] as { name: string }[],
    closedAt: "2026-12-08T10:00:00Z",
    stateReason,
    comments: comments.map((body) => ({ body })),
  });
  /** A gh stub: `issue list` replies without comments, `api graphql` with the comments of each issue its query names. */
  const ghWith = (tickets: ReturnType<typeof raw>[]) => {
    const slim = JSON.stringify(tickets.map(({ comments: _comments, ...rest }) => rest));
    const comments = Object.fromEntries(tickets.map(({ number, comments }) => [number, comments.map(({ body }) => body)]));
    return `case "$1 $2" in
"issue list") printf '%s' '${slim}' ;;
"api graphql") ${commentsGraphqlStub(comments)} ;;
esac`;
  };

  it("lists the announcement of each issue closed as completed, the latest where there are several", async (t) => {
    const gh = await recordingGh(
      t,
      ghWith([
        raw(7, "COMPLETED", ["📣 Announcement\nFirst.", "Thanks.", "📣 Announcement\nSecond."]),
        raw(6, "COMPLETED", ["No announcement here."]),
        raw(5, "NOT_PLANNED", ["📣 Announcement\nNever built."]),
      ]),
    );

    const { announcements, truncated } = await ghIssueTracker().listLandedAnnouncements(PILOT, SINCE);

    assert.equal(truncated, false);
    assert.deepEqual(announcements, [
      { ticket: { repo: PILOT, number: 7, title: "T7" }, announcement: "Second.", closedAt: new Date("2026-12-08T10:00:00Z") },
    ]);
    const call = (await gh.calls())[0] ?? [];
    assert.equal(call[call.indexOf("--search") + 1], "closed:>=2026-12-02T00:00:00.000Z reason:completed sort:closed-desc");
  });

  it("reads the comments of many tickets in a few batched queries, not one call per ticket", async (t) => {
    const tickets = Array.from({ length: 150 }, (_, i) => raw(i + 1, "COMPLETED", [`📣 Announcement\nT${i + 1}.`]));
    const gh = await recordingGh(t, ghWith(tickets));

    const { announcements } = await ghIssueTracker().listLandedAnnouncements(PILOT, SINCE);

    assert.equal(announcements.length, 150);
    assert.equal(announcements.find((a) => a.ticket.number === 150)?.announcement, "T150.");
    const calls = await gh.calls();
    assert.equal(calls.filter((c) => c[0] === "issue" && c[1] === "view").length, 0);
    const queries = calls.filter((c) => c[0] === "api" && c[1] === "graphql");
    assert.ok(queries.length > 0 && queries.length <= 3, `${queries.length} queries`);
    assert.ok(queries.every((c) => c.includes("owner=nadav-alon") && c.includes("name=pilot")));
  });

  it("leaves out a pull request ticket and a spec review ticket", async (t) => {
    await recordingGh(
      t,
      ghWith([
        { ...raw(8, "COMPLETED", ["📣 Announcement\nOwn."]), body: reviewBody(TICKET, pullRequestUrl("https://github.com/a/b/pull/3")) },
        { ...raw(9, "COMPLETED", ["📣 Announcement\nSpec."]), labels: [{ name: "spec-review" }] },
        raw(7, "COMPLETED", ["📣 Announcement\nReal."]),
      ]),
    );

    const { announcements } = await ghIssueTracker().listLandedAnnouncements(PILOT, SINCE);

    assert.deepEqual(announcements.map((a) => a.ticket.number), [7]);
  });

  it("lists every announcement and does not truncate where pull request tickets push the window past 200", async (t) => {
    const own = (n: number) => ({ ...raw(n, "COMPLETED", []), body: reviewBody(TICKET, pullRequestUrl("https://github.com/a/b/pull/3")) });
    const tickets = [
      ...Array.from({ length: 250 }, (_, i) => own(i + 1)),
      ...Array.from({ length: 150 }, (_, i) => raw(i + 1001, "COMPLETED", ["📣 Announcement\nReal."])),
    ];
    const gh = await recordingGh(t, ghWith(tickets));

    const { announcements, truncated } = await ghIssueTracker().listLandedAnnouncements(PILOT, SINCE);

    assert.equal(announcements.length, 150);
    assert.equal(truncated, false);
    const call = (await gh.calls())[0] ?? [];
    assert.ok(Number(call[call.indexOf("--limit") + 1]) > 400);
  });

  it("reports truncation when more than 200 tickets that are not pull request tickets come back", async (t) => {
    await recordingGh(t, ghWith(Array.from({ length: 201 }, (_, i) => raw(i + 1, "COMPLETED", []))));

    assert.equal((await ghIssueTracker().listLandedAnnouncements(PILOT, SINCE)).truncated, true);
  });

  it("reports truncation when a 201st closed issue comes back", async (t) => {
    await recordingGh(t, ghWith(Array.from({ length: 201 }, (_, i) => raw(i + 1, "COMPLETED", []))));

    const cut = await ghIssueTracker().listLandedAnnouncements(PILOT, SINCE);

    assert.equal(cut.truncated, true);
  });
});

describe("ghIssueTracker.listLandedAnnouncements on a big repo", () => {
  const BIG = repoSlug("nadav-alon/big");
  const SINCE = new Date("2026-12-02T00:00:00.000Z");

  it("finishes where the closed list with comments would pass 1 MiB, reading comments only for kept tickets", async (t) => {
    const tickets = Array.from({ length: 300 }, (_, i) => ({
      number: i + 1,
      title: `T${i + 1}`,
      body: "x".repeat(4000),
      blockedBy: { nodes: [] },
      parent: null,
      labels: [],
      closedAt: "2026-12-08T10:00:00Z",
      stateReason: "COMPLETED",
    }));
    const reply = JSON.stringify(tickets);
    assert.ok(reply.length > 1024 * 1024);
    const home = await tempHome("landed-big");
    const file = path.join(home, "reply.json");
    await writeFile(file, reply);
    const gh = await recordingGh(
      t,
      `case "$1 $2" in
"issue list") cat ${file} ;;
"api graphql") ${commentsGraphqlStub(Object.fromEntries(tickets.map(({ number }) => [number, ["📣 Announcement\nDone."]])))} ;;
esac`,
    );

    const { announcements, truncated } = await ghIssueTracker().listLandedAnnouncements(BIG, SINCE);

    assert.equal(announcements.length, 200);
    assert.equal(truncated, true);
    const calls = await gh.calls();
    const list = calls.find((c) => c[1] === "list") ?? [];
    assert.ok(!(list[list.indexOf("--json") + 1] ?? "").includes("comments"));
    const named = calls
      .filter((c) => c[1] === "graphql")
      .flatMap((c) => [...(c.find((a) => a.startsWith("query=")) ?? "").matchAll(/i(\d+): issue/g)].map(([, n]) => Number(n)));
    assert.equal(named.length, 200);
  });
});

describe("ghIssueTracker.listUiReviewTickets apps", () => {
  const PILOT = repoSlug("nadav-alon/pilot");

  it("carries the app a review's body names on its App line", async (t) => {
    await recordingGh(
      t,
      `echo '${JSON.stringify([
        { number: 5, title: "Review", body: "App: recipes", labels: [{ name: "ux-review" }], state: "OPEN", createdAt: "2026-10-30T09:00:00Z", closedAt: "0001-01-01T00:00:00Z" },
        { number: 3, title: "Earlier", body: "App: catalogue", labels: [{ name: "ux-review" }], state: "CLOSED", createdAt: "2026-10-01T08:00:00Z", closedAt: "2026-11-01T10:00:00Z" },
        { number: 2, title: "Single", body: "No app here", labels: [{ name: "ux-review" }], state: "OPEN", createdAt: "2026-09-01T08:00:00Z", closedAt: "0001-01-01T00:00:00Z" },
      ])}'`,
    );

    const reviews = await ghIssueTracker().listUiReviewTickets(PILOT, "ux-review");

    assert.deepEqual(
      reviews.map(({ app }) => app),
      ["recipes", "catalogue", undefined],
    );
  });

  it("ignores a body whose App line is not exactly `App: <name>`", async (t) => {
    const bodies = ["app: recipes", "**App:** recipes", "App: recipes (new)", "App: ..", "x App: recipes"];
    await recordingGh(
      t,
      `echo '${JSON.stringify(
        bodies.map((body, index) => ({ number: index + 1, title: "Review", body, labels: [{ name: "ux-review" }], state: "OPEN", createdAt: "2026-10-30T09:00:00Z", closedAt: "0001-01-01T00:00:00Z" })),
      )}'`,
    );

    const reviews = await ghIssueTracker().listUiReviewTickets(PILOT, "ux-review");

    assert.deepEqual(
      reviews.map(({ app }) => app),
      bodies.map(() => undefined),
    );
  });
});

describe("ghIssueTracker.listNeedsTriage and moveOutOfTriage", () => {
  const PILOT = repoSlug("nadav-alon/pilot");
  const issue = (fields: Record<string, unknown>) => ({
    number: 7,
    title: "Triage me",
    body: "The body",
    blockedBy: { nodes: [] },
    parent: null,
    labels: [{ name: "needs-triage" }],
    author: { login: "nadav-alon" },
    comments: [
      { body: "First", author: { login: "nadav-alon" } },
      { body: "Second", author: { login: "stranger" } },
      { body: "Third", author: null },
    ],
    updatedAt: "2026-12-10T10:00:00Z",
    ...fields,
  });

  it("lists the open needs-triage issues with their comments, open blockers and last change", async (t) => {
    const gh = await recordingGh(
      t,
      `echo '${JSON.stringify([
        issue({
          blockedBy: {
            nodes: [
              { number: 3, state: "OPEN", url: "https://github.com/nadav-alon/other/issues/3" },
              { number: 4, state: "CLOSED", url: "https://github.com/nadav-alon/pilot/issues/4" },
            ],
          },
        }),
      ])}'`,
    );

    const [candidate] = await ghIssueTracker().listNeedsTriage(PILOT);

    assert.equal(candidate?.ticket.number, 7);
    assert.equal(candidate?.body, "The body");
    assert.equal(candidate?.author, "nadav-alon");
    assert.deepEqual(candidate?.comments, ["First"]);
    assert.deepEqual(candidate?.openBlockers, [{ repo: "nadav-alon/other", number: 3 }]);
    assert.deepEqual(candidate?.updatedAt, new Date("2026-12-10T10:00:00Z"));
    const call = (await gh.calls())[0] ?? [];
    assert.equal(call[call.indexOf("--label") + 1], NEEDS_TRIAGE_LABEL);
    assert.equal(call[call.indexOf("--state") + 1], "open");
    assert.match(call[call.indexOf("--json") + 1] ?? "", /(^|,)author(,|$)/);
  });

  it("reports a ticket opened by a deleted account with no author", async (t) => {
    await recordingGh(t, `echo '${JSON.stringify([issue({ author: null })])}'`);

    const [candidate] = await ghIssueTracker().listNeedsTriage(PILOT);

    assert.equal(candidate?.author, null);
  });

  it("swaps needs-triage for the destination in one edit, adding no grant", async (t) => {
    const gh = await recordingGh(t, "true");

    await ghIssueTracker().moveOutOfTriage({ repo: PILOT, number: issueNumber(7) }, "ready-for-agent");

    const edit = callWith(await gh.calls(), "issue", "edit");
    assert.ok(edit);
    assert.equal(valueOf(edit, "--remove-label"), NEEDS_TRIAGE_LABEL);
    assert.equal(valueOf(edit, "--add-label"), READY_FOR_AGENT_LABEL);
    assert.ok(!edit.includes("turboable"));
  });
});

describe("ghIssueTracker.foreignEditSinceReady", () => {
  const DEV = "nadav-alon";
  const ticketIn = (name: string) => ({ repo: repoSlug(`${DEV}/${name}`), number: issueNumber(7) });
  const graphql = (issue: unknown) => JSON.stringify({ data: { repository: { issue } } });
  /** A `gh` that answers the collaborators read with `collaborators` and the graphql read with `answer`. */
  const stub = (collaborators: string[], answer: string) =>
    [
      `case "$1 $2" in`,
      `  "api graphql") cat <<'JSON'`,
      answer,
      `JSON`,
      `  ;;`,
      `  *) printf '%s\\n' ${collaborators.map((account) => `'${account}'`).join(" ")} ;;`,
      `esac`,
    ].join("\n");
  const labelled = (createdAt: string, name = READY_FOR_AGENT_LABEL) => ({ createdAt, label: { name } });

  it("names a body edit by another account after the label, in any order", async (t) => {
    await recordingGh(
      t,
      stub(
        [DEV, "helper"],
        graphql({
          userContentEdits: {
            nodes: [
              { createdAt: "2026-01-12T09:00:00Z", editor: { login: DEV } },
              { createdAt: "2026-01-11T09:00:00Z", editor: { login: "stranger" } },
            ],
          },
          timelineItems: { nodes: [labelled("2026-01-09T09:00:00Z"), labelled("2026-01-10T09:00:00Z")] },
        }),
      ),
    );
    // The developer's later edit is the last one: nothing to hand back.
    assert.equal(await ghIssueTracker().foreignEditSinceReady(ticketIn("edit-order")), undefined);
  });

  it("names a title change by another account, which userContentEdits does not carry", async (t) => {
    await recordingGh(
      t,
      stub(
        [DEV, "helper"],
        graphql({
          userContentEdits: { nodes: [] },
          renames: { nodes: [{ createdAt: "2026-01-11T09:00:00Z", actor: { login: "stranger" } }] },
          timelineItems: { nodes: [labelled("2026-01-10T09:00:00Z")] },
        }),
      ),
    );
    const edit = await ghIssueTracker().foreignEditSinceReady(ticketIn("title-rename"));
    assert.equal(edit?.by, "stranger");
    assert.equal(edit?.at.toISOString(), "2026-01-11T09:00:00.000Z");
  });

  it("uses the last time ready-for-agent was applied, ignoring other labels, so relabelling approves an edit", async (t) => {
    await recordingGh(
      t,
      stub(
        [DEV, "helper"],
        graphql({
          userContentEdits: { nodes: [{ createdAt: "2026-01-11T09:00:00Z", editor: { login: "stranger" } }] },
          timelineItems: {
            nodes: [labelled("2026-01-10T09:00:00Z"), labelled("2026-01-12T09:00:00Z"), labelled("2026-01-13T09:00:00Z", "bug")],
          },
        }),
      ),
    );
    assert.equal(await ghIssueTracker().foreignEditSinceReady(ticketIn("relabelled")), undefined);
  });

  it("names an editor GitHub no longer has as null", async (t) => {
    await recordingGh(
      t,
      stub(
        [DEV, "helper"],
        graphql({
          userContentEdits: { nodes: [{ createdAt: "2026-01-11T09:00:00Z", editor: null }] },
          timelineItems: { nodes: [labelled("2026-01-10T09:00:00Z")] },
        }),
      ),
    );
    const edit = await ghIssueTracker().foreignEditSinceReady(ticketIn("ghost-editor"));
    assert.equal(edit?.by, null);
  });

  it("refuses an answer with no such issue", async (t) => {
    await recordingGh(t, stub([DEV, "helper"], graphql(null)));
    await assert.rejects(ghIssueTracker().foreignEditSinceReady(ticketIn("no-issue")), /no such issue/);
  });

  it("reads no edit history of a ticket the developer opened where the developer is the only collaborator", async (t) => {
    const gh = await recordingGh(t, stub([DEV], graphql(null)));
    const ticket = ticketIn("sole-editor");

    assert.equal(await ghIssueTracker().foreignEditSinceReady(ticket, login(DEV)), undefined);
    assert.equal(await ghIssueTracker().foreignEditSinceReady(ticket, login(DEV)), undefined);

    const calls = await gh.calls();
    assert.equal(callWith(calls, "api", "graphql"), undefined);
    assert.equal(calls.filter((call) => call.some((arg) => arg.endsWith("/collaborators"))).length, 1);
  });

  it("reads the edit history of a ticket someone else opened, even where the developer is the only collaborator", async (t) => {
    await recordingGh(
      t,
      stub(
        [DEV],
        graphql({
          userContentEdits: { nodes: [{ createdAt: "2026-01-11T09:00:00Z", editor: { login: "stranger" } }] },
          timelineItems: { nodes: [labelled("2026-01-10T09:00:00Z")] },
        }),
      ),
    );
    const edit = await ghIssueTracker().foreignEditSinceReady(ticketIn("stranger-opened"), login("stranger"));
    assert.equal(edit?.by, "stranger");
  });

  it("reads the edit history where the collaborators cannot be read", async (t) => {
    const gh = await recordingGh(
      t,
      [`case "$1 $2" in`, `  "api graphql") echo '${graphql({ userContentEdits: { nodes: [] }, timelineItems: { nodes: [] } })}' ;;`, `  *) exit 1 ;;`, `esac`].join("\n"),
    );
    assert.equal(await ghIssueTracker().foreignEditSinceReady(ticketIn("no-collaborators"), login(DEV)), undefined);
    assert.ok(callWith(await gh.calls(), "api", "graphql"));
  });
});
