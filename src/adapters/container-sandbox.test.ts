import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { promisify } from "node:util";

import { routeRunDiscoveries } from "../discovery-routing.ts";
import { REASON_QUOTED } from "../hand-back.ts";
import { epochMilliseconds } from "../ports/epoch-milliseconds.ts";
import { epochSeconds } from "../ports/epoch-seconds.ts";
import { imageTag, type ImageTag } from "../ports/image-tag.ts";
import { projectCredential, type ProjectCredential } from "../ports/project-credential.ts";
import { usedPercentage } from "../ports/used-percentage.ts";
import { withCheckoutLock } from "./checkout-lock.ts";
import { MANAGER_HOME } from "./manager-home.ts";
import {
  AgentNeverRan,
  containerSandbox,
  DISCOVERIES_DIRECTORY,
  dockerNeverRanMessage,
  pruneOldDiscoveries,
  pruneOldTranscripts,
  RUN_ANSWER_SCHEMA,
  branchMovedFrom,
  SALVAGE_COMMIT_MESSAGE,
  STALL_POLL_INTERVAL,
  STALL_TIMEOUT,
  STREAM_TAIL,
  TRANSCRIPT_RETENTION,
  TRANSCRIPTS_DIRECTORY,
  type AgentRun,
  type Container,
  type Credential,
  type Mount,
  type PullRequestHead,
} from "./container-sandbox.ts";
import { readUsageSnapshot, recordUsage, type UsageObservation } from "./usage-snapshot.ts";
import {
  branch,
  checkout,
  containerPath,
  RESERVED_CONTAINER_PATHS,
  commitSha,
  effortLevel,
  hostPath,
  issueNumber,
  milliseconds,
  modelName,
  NIT_SECTION_HEADING,
  nits,
  pullRequestUrl,
  announcement,
  repoSlug,
  reviewFindingTemplate,
  ticketGist,
  tokenCount,
  type OnRunProgress,
  type RunProgress,
  UNIFORM_FILES,
  usd,
  type ApplyReviewOutcome,
  type ApplyReviewTicket,
  type Branch,
  type Checkout,
  type Milliseconds,
  type RebaseOutcome,
  type RebaseTicket,
  type ReviewOutcome,
  type ReviewTicket,
  type RunOutcome,
  type Sandbox,
  type SpecReviewOutcome,
  type SpecReviewTicket,
  type Ticket,
  type UxReviewTicket,
  type DesignReviewTicket,
} from "../ports/index.ts";
import {
  AGENT_BRIEF_BODY,
  BUDGET_EXHAUSTED_JSON_RESULT,
  BUDGET_EXHAUSTED_STDOUT,
  FakeIssueTracker,
  gate,
  HANGS,
  LIMIT_REFUSAL,
  PROVIDER_FAILURE_JSON_RESULT,
  PROVIDER_FAILURE_PROSE,
  PROVIDER_FAILURE_STDOUT,
  recordingGh,
  recordingDocker,
  structuredStdout,
  tempHome,
  valueOf,
  type RecordedDocker,
} from "../testing/index.ts";

const run = promisify(execFile);

/**
 * Lets git use the file transport for a submodule while the calling suite
 * runs: git refuses it by default, and the fixtures' submodules are local
 * repositories. Appended after any `GIT_CONFIG_*` the environment already
 * sets and put back afterwards, so no other test sees it.
 */
function allowFileSubmodules(): void {
  const names = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_", "GIT_CONFIG_VALUE_"];
  let saved: Record<string, string | undefined> = {};
  before(() => {
    const index = Number(process.env["GIT_CONFIG_COUNT"] ?? "0");
    const keys = [names[0]!, `${names[1]}${index}`, `${names[2]}${index}`];
    saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    process.env["GIT_CONFIG_COUNT"] = String(index + 1);
    process.env[keys[1]!] = "protocol.file.allow";
    process.env[keys[2]!] = "always";
  });
  after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

/**
 * Where this file's own tests keep their transcripts — never the checkout's
 * real `transcripts/` (`container-sandbox.ts`), so running this file never
 * leaves directories behind in the repository itself.
 */
const TEST_HOME = await tempHome("container-sandbox-home");

/** `containerSandbox`, with its transcripts kept under `TEST_HOME` rather than the checkout's own. */
function testSandbox(
  container?: Container,
  pullRequestHead?: PullRequestHead,
  onPoll?: () => void,
  gitRetryDelay?: Milliseconds,
): Sandbox {
  return containerSandbox(container, pullRequestHead, TEST_HOME, onPoll, undefined, gitRetryDelay);
}

/** The `kind` variant of `result`, absent if it ended any other way. */
function variant<
  Outcome extends RunOutcome | ReviewOutcome | ApplyReviewOutcome | RebaseOutcome,
  Kind extends Outcome["kind"],
>(result: Outcome, kind: Kind): Extract<Outcome, { kind: Kind }> | undefined {
  return result.kind === kind
    ? (result as Extract<Outcome, { kind: Kind }>)
    : undefined;
}

const TICKET: Ticket = {
  repo: repoSlug("nadav-alon/pilot"),
  number: issueNumber(7),
  title: "Run a ticket in the sandbox",
};

const REVIEW_TICKET: ReviewTicket = {
  repo: repoSlug("nadav-alon/pilot"),
  number: issueNumber(42),
  title: "Review the draft pull request for #7",
  pullRequest: {
    kind: "review",
    url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
  },
};

const SPEC_REVIEW_TICKET: SpecReviewTicket = {
  repo: repoSlug("nadav-alon/pilot"),
  number: issueNumber(50),
  title: "Review the loop spec",
  specReview: true,
};

const UX_REVIEW_TICKET: UxReviewTicket = {
  repo: repoSlug("nadav-alon/pilot"),
  number: issueNumber(51),
  title: "Review how the app feels",
  uxReview: true,
};

const DESIGN_REVIEW_TICKET: DesignReviewTicket = {
  repo: repoSlug("nadav-alon/pilot"),
  number: issueNumber(52),
  title: "Review how the app looks",
  designReview: true,
};

const BRANCH = "issue-7-run-a-ticket-in-the-sandbox";

/** What the loop would have taken off the budget for one run. */
const CEILING = usd(5);
const TEST_IMAGE = imageTag("side-projects-sandbox:test");

/**
 * A project checkout with one commit on `main`, which is what the repo host
 * hands the sandbox. Only the git half of the adapter is exercised here; the
 * container half needs docker and a credential, and is injected instead.
 */
async function project(
  objectFormat: "sha1" | "sha256" = "sha1",
): Promise<Checkout> {
  const directory = checkout(await mkdtemp(path.join(tmpdir(), "sandbox-")));
  await run("git", [
    "init",
    "--initial-branch=main",
    `--object-format=${objectFormat}`,
    directory,
  ]);
  await identify(directory);
  await writeFile(path.join(directory, "README.md"), "pilot\n");
  await run("git", ["-C", directory, "add", "."]);
  await run("git", ["-C", directory, "commit", "--message", "First"]);
  // What `gh repo clone` leaves, and the project image resolves a default from:
  // a real `origin` holding `main`, with `origin/HEAD` recorded.
  const hosted = await mkdtemp(path.join(tmpdir(), "sandbox-hosted-"));
  await run("git", [
    "init",
    "--bare",
    "--initial-branch=main",
    `--object-format=${objectFormat}`,
    hosted,
  ]);
  await run("git", ["-C", directory, "remote", "add", "origin", hosted]);
  await run("git", ["-C", directory, "push", "--quiet", "origin", "main"]);
  await run("git", ["-C", directory, "remote", "set-head", "origin", "main"]);
  return directory;
}

/**
 * Adds a submodule at `latex` to `directory`, pinned at a commit holding
 * `main.tex`, and commits it. Answers the submodule's own repository.
 */
async function addSubmodule(directory: Checkout): Promise<Checkout> {
  const remote = await addSubmoduleUnpushed(directory);
  // A run starts from the remote's default branch, so the commit counts as
  // pushed there, as `project` leaves the first one.
  await run("git", ["-C", directory, "push", "--quiet", "origin", "main"]);
  return remote;
}

/** Commits the submodule to `directory` without pushing it, so `origin/main` stays where it was. */
async function addSubmoduleUnpushed(directory: Checkout): Promise<Checkout> {
  const remote = checkout(await mkdtemp(path.join(tmpdir(), "submodule-")));
  await run("git", ["init", "--initial-branch=main", remote]);
  await identify(remote);
  await writeFile(path.join(remote, "main.tex"), "paper\n");
  await run("git", ["-C", remote, "add", "."]);
  await run("git", ["-C", remote, "commit", "--message", "Paper"]);
  await run("git", ["-C", directory, "submodule", "add", remote, "latex"]);
  await run("git", ["-C", directory, "commit", "--message", "Add the paper"]);
  return remote;
}

/**
 * Forgets everything `directory` holds of its submodule at `latex`, its
 * clone of the remote included, so nothing it still has can stand in for the
 * remote.
 */
async function forgetSubmodule(directory: Checkout): Promise<void> {
  await run("git", ["-C", directory, "submodule", "deinit", "--force", "latex"]);
  await rm(path.join(directory, ".git", "modules"), { recursive: true, force: true });
}

/**
 * Pushes a commit adding a submodule to the branch `hosted` carries, which
 * the project checkout's own commit does not pin. Answers the submodule's remote.
 */
async function pullRequestPinningSubmodule(hosted: string): Promise<Checkout> {
  const elsewhere = checkout(await mkdtemp(path.join(tmpdir(), "sandbox-elsewhere-")));
  await run("git", ["clone", "--quiet", "--branch", BRANCH, hosted, elsewhere]);
  await identify(elsewhere);
  const remote = await addSubmoduleUnpushed(elsewhere);
  await run("git", ["-C", elsewhere, "push", "--quiet", "origin", BRANCH]);
  return remote;
}

/** Commits a new file `name` to `directory`'s current branch. */
async function commitFile(directory: string, name: string, message: string): Promise<void> {
  await writeFile(path.join(directory, name), `${name}\n`);
  await run("git", ["-C", directory, "add", "."]);
  await run("git", ["-C", directory, "commit", "--message", message]);
}

/** What the sandbox image does for a real run, done here for a fake one. */
async function identify(directory: string): Promise<void> {
  await run("git", ["-C", directory, "config", "user.email", "t@example.com"]);
  await run("git", ["-C", directory, "config", "user.name", "Test"]);
}

async function headOf(directory: string, revision = "HEAD"): Promise<string> {
  const { stdout } = await run("git", ["-C", directory, "rev-parse", revision]);
  return stdout.trim();
}

async function branchesIn(directory: string): Promise<string[]> {
  const { stdout } = await run("git", [
    "-C",
    directory,
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
  ]);
  return stdout.split("\n").filter((line) => line !== "");
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

/** The paths tracked on `ref` in `directory`, however they got there. */
async function filesOn(directory: string, ref: string): Promise<string[]> {
  const { stdout } = await run("git", [
    "-C",
    directory,
    "ls-tree",
    "-r",
    "--name-only",
    ref,
  ]);
  return stdout.split("\n").filter((line) => line !== "");
}

/** The subject line of `ref`'s own commit in `directory`. */
async function subjectOf(directory: string, ref: string): Promise<string> {
  const { stdout } = await run("git", [
    "-C",
    directory,
    "log",
    "--format=%s",
    "-1",
    ref,
  ]);
  return stdout.trim();
}

/** An agent that commits `files` and reports having spent `tokensUsed`. */
function agentCommitting(
  files: string[],
  tokensUsed = 0,
  output = "",
): Container {
  return async ({ directory }) => {
    await identify(directory);
    for (const file of files) {
      await writeFile(path.join(directory, file), `${file}\n`);
      await run("git", ["-C", directory, "add", "."]);
      await run("git", ["-C", directory, "commit", "--message", `Add ${file}`]);
    }
    return { output, tokensUsed: tokenCount(tokensUsed) };
  };
}

/**
 * Writes a session transcript the way the real agent CLI lays one out under
 * `TRANSCRIPT_MOUNT`: one directory per project, named for its working
 * directory (always `/repo` in the container, escaped to `-repo`), holding
 * one `.jsonl` per session.
 */
async function writeTranscript(
  transcriptDirectory: string,
  name = "session.jsonl",
): Promise<string> {
  const projectDir = path.join(transcriptDirectory, "-repo");
  await mkdir(projectDir, { recursive: true });
  const file = path.join(projectDir, name);
  await writeFile(file, '{"type":"summary"}\n');
  return file;
}

/**
 * Writes one discovery JSON file into `discoveriesDirectory`, the way an
 * agent would through its `/discoveries` mount.
 */
async function writeDiscovery(
  discoveriesDirectory: string,
  contents: unknown,
  name: string,
): Promise<string> {
  const file = path.join(discoveriesDirectory, name);
  await writeFile(
    file,
    typeof contents === "string" ? contents : JSON.stringify(contents),
  );
  return file;
}

/**
 * Asserts `asked` states the four discovery kinds, the `/discoveries` path
 * and shape, the blocking-kind rule and the one-suggestion limit —
 * everything `DISCOVERY_INSTRUCTIONS` promises, whichever of the five
 * entry points built the prompt. Shared rather than repeated at each: all
 * five embed the one constant, so tightening its wording should mean
 * editing one assertion, not five.
 */
/** Stream output where the agent calls `tool` once, then finishes. */
function streamedTool(tool: string): string {
  return [
    JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: tool }] } }),
    structuredStdout("Done."),
  ].join("\n");
}

/** Assert `reported` is what a run of `streamedTool(tool)` reports. */
function assertReportedTool(reported: RunProgress[], tool: string): void {
  assert.deepEqual(
    reported.map((progress) => progress.toolCalls),
    [1, 1],
  );
  assert.equal(reported.at(-1)?.lastTool?.name, tool);
}

function assertDiscoveryInstructions(asked: string): void {
  assert.match(asked, /correction/);
  assert.match(asked, /prerequisite/);
  assert.match(asked, /clarification/);
  assert.match(asked, /suggestion/);
  assert.match(asked, /\/discoveries/);
  assert.match(asked, /"kind"/);
  assert.match(asked, /"title"/);
  assert.match(asked, /"body"/);
  assert.match(asked, /stop without committing further/);
  assert.match(asked, /already ticketed and still open, add a line naming it/);
  assert.match(asked, /an open pull request's own closing issue counts as/);
  assert.match(asked, /at most one suggestion/);
  assert.match(asked, /"ready": true/);
  assert.match(asked, /agent brief/);
  assert.match(asked, /names, glossary entries, prose, comments or wrapping is a nit/);
  assert.match(asked, /a nit is never filed as a discovery/);
}

/**
 * Lets the real, un-mocked filesystem I/O `watchForStall`'s own poll started
 * catch up before the next assertion or `tick` — `t.mock.timers.tick` only
 * advances the virtual clock and runs due timers synchronously, so a poll's
 * own `stat` still resolves on the real event loop, one real turn later.
 */
async function flushRealIo(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * The number of steps `advancePastStall` ticks through — also `STALL_STEP`'s
 * own divisor, so the "twice `STALL_TIMEOUT`" guarantee below can't drift
 * out of step with the loop that relies on it.
 */
const STALL_STEPS = 20;

/** The step `advancePastStall` ticks by. */
const STALL_STEP: Milliseconds = milliseconds(
  Math.ceil((STALL_TIMEOUT * 2) / STALL_STEPS),
);

/**
 * Advances mocked time well past `STALL_TIMEOUT` in several steps, flushing
 * real I/O between each, rather than in one `tick`.
 *
 * Every poll inside a single `tick` call sees the same final mocked
 * `Date.now()`, so a transcript written just before ticking would look
 * freshly grown to every poll within whichever step first observes it, not
 * only the first — resetting the idle clock to that step's own end rather
 * than to zero. Advancing twice `STALL_TIMEOUT` over enough steps keeps the
 * remainder comfortably past the window even against that worst case.
 */
async function advancePastStall(t: TestContext): Promise<void> {
  for (let i = 0; i < STALL_STEPS; i++) {
    t.mock.timers.tick(STALL_STEP);
    await flushRealIo();
  }
}

/**
 * The real, ref'd margin `boundedByRealTime` and `advanceUntilSettled` budget
 * against `HANGS.timeout` — node:test's own per-test timeout timer is
 * unref'd (see `HANGS`), so it never fires on its own while nothing else
 * keeps the event loop alive, and a genuine hang here would otherwise stall
 * forever rather than fail, taking every later test in the file down with it
 * (see #1020). This margin is how long before `HANGS.timeout` a real timer
 * of ours fires instead.
 */
const REAL_DEADLINE_MARGIN: Milliseconds = milliseconds(5_000);

/** How long `boundedByRealTime` gives a run to settle, in real time. */
const RUN_DEADLINE: Milliseconds = milliseconds(HANGS.timeout - REAL_DEADLINE_MARGIN);

/**
 * `run`, bounded by real wall-clock time rather than node:test's own
 * per-test timeout. A real, ref'd `setTimeout` both keeps the event loop
 * alive and fails this test alone, loudly, with its own message, if `run`
 * never settles within `ms` — see `REAL_DEADLINE_MARGIN`'s own doc comment
 * for why that backstop has to be real time, not node:test's.
 */
async function boundedByRealTime<T>(run: Promise<T>, ms: Milliseconds): Promise<T> {
  let timer!: NodeJS.Timeout;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`a run never settled after ${ms}ms of real time`)),
      ms,
    );
  });
  try {
    return await Promise.race([run, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A signal that settles once `watchForStall`'s own poll has actually
 * happened, and resets itself for the next one — `onPoll`, passed to
 * `testSandbox`, is what calls it. Lets a test wait on a poll itself having
 * happened, rather than guess how many real event-loop turns its `stat`
 * takes (#1020's "wait on a signal the code under test actually gives ...
 * the watcher having polled").
 */
function pollSignal(): { onPoll: () => void; next: () => Promise<void> } {
  let resolvePending: () => void = () => {};
  let pending = new Promise<void>((resolve) => {
    resolvePending = resolve;
  });
  return {
    onPoll: () => {
      const resolveThisOne = resolvePending;
      pending = new Promise((resolve) => {
        resolvePending = resolve;
      });
      resolveThisOne();
    },
    next: () => pending,
  };
}

/**
 * `advancePastStall`, then keeps advancing mocked time one real poll at a
 * time — waiting for `poll` to say the watcher has actually finished each
 * one, rather than guessing how many real event-loop turns its `stat` takes
 * — until `run` settles.
 *
 * A poll's real `stat` can be delayed by more than one step's worth of real
 * time on a slow enough runner; guessing a fixed number of flush turns risks
 * moving mocked time on before it lands. Waiting on the poll itself removes
 * that risk regardless of how late it lands. `boundedByRealTime` still
 * bounds the whole wait in real time, so a run that never settles fails this
 * test alone, loudly, instead of the silent fallthrough that let a hang here
 * cascade into the rest of the file (#1020).
 */
async function advanceUntilSettled(
  t: TestContext,
  run: Promise<unknown>,
  poll: { next: () => Promise<void> },
): Promise<void> {
  let settled = false;
  const settle = () => {
    settled = true;
  };
  void run.then(settle, settle);

  await advancePastStall(t);

  await boundedByRealTime(
    (async () => {
      while (!settled) {
        t.mock.timers.tick(STALL_POLL_INTERVAL);
        await Promise.race([poll.next(), run]);
      }
    })(),
    RUN_DEADLINE,
  );
}

/**
 * Agents that, once started, wait to be released before doing what
 * `afterRelease` does — so a test can see how many are in progress at once.
 *
 * `allInProgress` settles once `count` of them are in progress together, and
 * never otherwise: a sandbox that only ever starts one fails the test by its
 * timeout rather than by a guess at how long is long enough.
 */
function heldAgents(
  count: number,
  afterRelease: Container,
): { container: Container; allInProgress: Promise<void>; release: () => void } {
  const started = gate();
  const released = gate();
  let inProgress = 0;

  return {
    container: async (options) => {
      inProgress += 1;
      if (inProgress === count) {
        started.open();
      }
      await released.opened;
      return afterRelease(options);
    },
    allInProgress: started.opened,
    release: released.open,
  };
}

/**
 * Captured from the real CLI, signed in: `claude --print "say hi" --model
 * this-model-does-not-exist-xyz --output-format json` exits 1, printing this
 * envelope (trimmed to the fields the adapter or a reader cares about) to
 * stdout and the line below to stderr — see `MODEL_REFUSAL` in
 * container-sandbox.ts.
 */
const MODEL_REFUSAL_WORDS =
  "There's an issue with the selected model (this-model-does-not-exist-xyz). It may not exist or you may not have access to it. Run --model to pick a different model.";
const MODEL_REFUSAL_STDOUT = JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: true,
  api_error_status: 404,
  terminal_reason: "api_error",
  num_turns: 1,
  total_cost_usd: 0,
  usage: {
    input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    output_tokens: 0,
  },
  permission_denials: [],
  result: MODEL_REFUSAL_WORDS,
});
const MODEL_REFUSAL_STDERR =
  '[claude-code:unrecognized_model] {"model":"this-model-does-not-exist-xyz","query_source":"sdk"}\n';

/**
 * What a container hands back once a provider failure cut the run off: the
 * failure the CLI exited with, and the words it said, which is all
 * `endingOf` reads. How those words are recognised in what the CLI actually
 * wrote is the docker container's own half — see the provider-failure tests
 * under "reading what the agent CLI said".
 */
const PROVIDER_FAILED_RUN = {
  output: PROVIDER_FAILURE_JSON_RESULT,
  tokensUsed: tokenCount(0),
  failure: "Command failed: docker run",
  providerFailure: PROVIDER_FAILURE_JSON_RESULT,
};

/** `PROVIDER_FAILURE_STDOUT`, with `api_error_status` replaced by `status`. */
function providerFailureStdoutWithStatus(status: number | null): string {
  return JSON.stringify({
    ...JSON.parse(PROVIDER_FAILURE_STDOUT),
    api_error_status: status,
  });
}

describe("containerSandbox", () => {
  allowFileSubmodules();

  it("runs the agent on a clone of its own, never on the checkout", async () => {
    const directory = await project();
    const seen: string[] = [];
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      seen.push(mounted);
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(seen.length, 1);
    assert.notEqual(seen[0], directory);
  });

  it("hands the agent a clone with each submodule's files at the pinned commit", async () => {
    const directory = await project();
    await addSubmodule(directory);
    let seen: string | undefined;
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      seen = await readFile(path.join(mounted, "latex", "main.tex"), "utf8").catch(() => undefined);
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(seen, "paper\n");
  });

  it("brings the project checkout's submodule level before the run when it was never initialised", async () => {
    const directory = await project();
    await addSubmodule(directory);
    await run("git", ["-C", directory, "submodule", "deinit", "--force", "latex"]);
    const sandbox = testSandbox(async () => ({ output: "", tokensUsed: tokenCount(0) }));

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(await readFile(path.join(directory, "latex", "main.tex"), "utf8"), "paper\n");
  });

  it("brings the project checkout's submodule level before the run when its pointer moved", async () => {
    const directory = await project();
    const remote = await addSubmodule(directory);
    const sandbox = testSandbox(async () => ({ output: "", tokensUsed: tokenCount(0) }));
    const request = { ticket: TICKET, checkout: directory, spendCeiling: CEILING, image: TEST_IMAGE };

    await writeFile(path.join(remote, "main.tex"), "revised\n");
    await run("git", ["-C", remote, "commit", "--all", "--message", "Revise"]);
    await run("git", ["-C", path.join(directory, "latex"), "pull", "--quiet", "origin", "main"]);
    await run("git", ["-C", directory, "commit", "--all", "--message", "Move the pointer"]);
    await run("git", ["-C", path.join(directory, "latex"), "checkout", "--quiet", "HEAD~1"]);

    await sandbox.run(request);

    assert.equal(await readFile(path.join(directory, "latex", "main.tex"), "utf8"), "revised\n");
  });

  it("refuses the run, naming the project, the path and the reason, when a submodule cannot be populated", async () => {
    const directory = await project();
    const remote = await addSubmodule(directory);
    await forgetSubmodule(directory);
    await rm(remote, { recursive: true });
    let started = false;
    const sandbox = testSandbox(async () => {
      started = true;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await assert.rejects(
      sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      (error: Error) =>
        error.name === "SubmoduleRefused" &&
        error.message.includes(directory) &&
        error.message.includes("latex") &&
        // What git says of a remote that is gone, not the command it ran.
        /does not exist|not a git repository|Could not read/.test(error.message) &&
        !error.message.includes("Command failed"),
    );
    assert.equal(started, false);
  });

  it("calls onStarted with the run's own transcript directory, before the container is even asked to run", async () => {
    const directory = await project();
    let seenInContainer = "";
    const sandbox = testSandbox(async ({ transcriptDirectory: seen }) => {
      seenInContainer = seen;
      return { output: "", tokensUsed: tokenCount(0) };
    });
    let seenByCaller: string | undefined;

    await sandbox.run(
      { image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING },
      (started) => {
        seenByCaller = started.transcriptDirectory;
      },
    );

    assert.equal(seenByCaller, seenInContainer);
  });

  /**
   * The clone is bind-mounted into the container on its own. A `git worktree`
   * would put a `.git` *file* there pointing at an absolute path in the parent
   * repository, which does not exist inside the container — so the agent could
   * not run git at all, and a run's whole product is commits.
   */
  it("gives the agent a repository that stands on its own", async () => {
    const directory = await project();
    let checked = false;
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      const git = await stat(path.join(mounted, ".git"));
      assert.ok(git.isDirectory(), ".git must be a directory, not a pointer");
      checked = true;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.ok(checked);
  });

  /**
   * The clone's `origin` is a path on this filesystem, so `gh` has no repo to
   * resolve from it. Without the flag the agent cannot read its ticket and
   * implements the title.
   */
  it("tells the agent which GitHub repo its ticket is in", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.match(asked, /gh issue view 7 --repo nadav-alon\/pilot/);
  });

  it("names both standards files as the standards the run follows", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.match(asked, /docs\/agents\/coding-standards\.md/);
    assert.match(asked, /docs\/project-standards\.md/);
  });

  it("asks for one commit per behavior, made as soon as that behavior's test passes, and still forbids pushing and opening a pull request", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.match(asked, /Commit each behavior as its own commit.*as\s+soon as that behavior's test passes/);
    assert.match(asked, /do not push, and do\s+not open a pull request/);
  });

  it("asks an implementation run to run the repo's typecheck and tests and leave the branch green", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.match(asked, /run the repo's typecheck and its tests and leave the branch green/);
    assert.match(asked, /any further check its agent instructions name/);
  });

  it("asks for a self-caused nit fixed in its own commit, and any other nit listed under the fixed heading in the pull request body", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.match(asked, /nit your own change causes.*is fixed in that same commit/);
    assert.match(asked, /Any other nit you notice is not a discovery/);
    assert.match(asked, /`nits` field of your final structured answer/);
    assert.doesNotMatch(asked, /TICKET GIST/);
  });

  it("asks for the optional announcement on an announceable ticket, and says when to leave it out", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({
      image: TEST_IMAGE,
      ticket: { ...TICKET, announceable: true },
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /optional `announcement`/);
    assert.match(asked, /Leave the field out when a user of the project would not notice/);
  });

  it("does not ask for an announcement on a ticket that is not announceable", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.doesNotMatch(asked, /announcement/);
  });

  it("tells the agent the four discovery kinds, the path and shape to file one, and the one-suggestion limit", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assertDiscoveryInstructions(asked);
  });

  it("lists the open issues already discovered against the ticket, and says not to file a suggestion one covers", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      discovered: [
        { number: issueNumber(165), title: "Add the missing email check" },
        { number: issueNumber(170), title: "Validate emails" },
      ],
    });

    assertDiscoveryInstructions(asked);
    assert.match(asked, /#165 <ticket-content label="title">Add the missing email check<\/ticket-content>; #170 <ticket-content label="title">Validate emails<\/ticket-content>\./);
    assert.match(asked, /Do not file a suggestion one of them already covers/);
  });

  it("gives the discovery prompt unchanged when no issue was discovered against the ticket", async () => {
    const directory = await project();
    const asks: string[] = [];
    const sandbox = testSandbox(async ({ prompt }) => {
      asks.push(prompt);
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING, discovered: [] });

    assert.equal(asks[1], asks[0]);
    assert.doesNotMatch(asks[0] ?? "", /already discovered/);
  });

  it("asks docker for no model when the request names none", async () => {
    const directory = await project();
    let seen: string | undefined = "unset";
    const sandbox = testSandbox(async ({ model }) => {
      seen = model;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(seen, undefined);
  });

  it("passes the request's model to the agent CLI as a single value", async () => {
    const directory = await project();
    let seen: string | undefined;
    const sandbox = testSandbox(async ({ model }) => {
      seen = model;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("opus"),
    });

    assert.equal(seen, "opus");
  });

  it("leaves the agent's commits on a branch named for the ticket", async () => {
    const directory = await project();
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
    const finished = variant(result, "finished");

    assert.equal(finished?.branch, BRANCH);
    assert.deepEqual(await branchesIn(directory), [BRANCH, "main"]);
    assert.equal(await headOf(directory, BRANCH), finished?.commits.at(-1));
  });

  it("starts from the remote's default branch when the checkout is parked on another", async () => {
    const { directory, hosted } = await hostedProject();
    await run("git", ["-C", directory, "switch", "--quiet", "--create", "parked"]);
    await commitFile(directory, "parked.md", "Parked");
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const finished = variant(
      await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      "finished",
    );

    assert.equal(finished?.commits.length, 1);
    assert.deepEqual(await filesOn(directory, BRANCH), ["README.md", "one.txt"]);
    assert.equal(await headOf(directory, `${BRANCH}~1`), await headOf(hosted, "main"));
  });

  it("starts from the remote's default branch freshly fetched", async () => {
    const { directory, hosted } = await hostedProject();
    const elsewhere = checkout(await mkdtemp(path.join(tmpdir(), "sandbox-elsewhere-")));
    await run("git", ["clone", "--quiet", hosted, elsewhere]);
    await identify(elsewhere);
    await commitFile(elsewhere, "merged.md", "Merged");
    await run("git", ["-C", elsewhere, "push", "--quiet", "origin", "main"]);
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(await headOf(directory, `${BRANCH}~1`), await headOf(elsewhere));
  });

  it("starts from the remote's default branch when the checkout is detached elsewhere", async () => {
    const directory = await project();
    await run("git", ["-C", directory, "switch", "--quiet", "--create", "parked"]);
    await commitFile(directory, "parked.md", "Parked");
    await run("git", ["-C", directory, "checkout", "--quiet", "--detach"]);
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const finished = variant(
      await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      "finished",
    );

    assert.equal(finished?.branch, BRANCH);
    assert.equal(finished?.commits.length, 1);
    assert.equal(await headOf(directory, `${BRANCH}~1`), await headOf(directory, "origin/main"));
  });

  it("fails at its start when the checkout has no origin/HEAD", async () => {
    const directory = await project();
    // Git 2.48+ re-creates a missing origin/HEAD on fetch unless told not to.
    await run("git", ["-C", directory, "config", "remote.origin.followRemoteHEAD", "never"]);
    await run("git", ["-C", directory, "remote", "set-head", "origin", "--delete"]);
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    await assert.rejects(
      sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );
  });

  it("leaves the branch the checkout is on untouched", async () => {
    const directory = await project();
    const before = await headOf(directory);
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(await headOf(directory), before);
    assert.equal(await headOf(directory, "main"), before);
  });

  it("returns every commit the agent made, oldest first", async () => {
    const directory = await project();
    const sandbox = testSandbox(agentCommitting(["one.txt", "two.txt"]));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
    const finished = variant(result, "finished");

    const { stdout } = await run("git", [
      "-C",
      directory,
      "log",
      "--format=%H %s",
      "--reverse",
      `main..${finished?.branch}`,
    ]);
    const log = stdout.trim().split("\n");
    assert.deepEqual(
      log.map((line) => line.split(" ")[0]),
      finished?.commits,
    );
    assert.match(log[0] ?? "", /Add one\.txt/);
    assert.match(log[1] ?? "", /Add two\.txt/);
  });

  it("returns the commits of a repository whose object ids are SHA-256", async () => {
    const directory = await project("sha256");
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
    const finished = variant(result, "finished");

    assert.equal(finished?.commits.length, 1);
    assert.equal(finished?.commits[0]?.length, 64);
    assert.equal(await headOf(directory, BRANCH), finished?.commits.at(-1));
  });

  it("reports no commits, and leaves no branch, when the agent committed nothing", async () => {
    const directory = await project();
    const sandbox = testSandbox(agentCommitting([]));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.deepEqual(variant(result, "finished")?.commits, []);
    assert.deepEqual(await branchesIn(directory), ["main"]);
  });

  it("returns the agent's own output and what the run cost", async () => {
    const directory = await project();
    const sandbox = testSandbox(
      agentCommitting([], 42_000, "implemented the thing"),
    );

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "finished");
    assert.equal(variant(result, "finished")?.output, "implemented the thing");
    assert.equal(result.tokensUsed, tokenCount(42_000));
  });

  it("asks for the gist, and whether it gave up, as fields of its structured answer", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.match(asked, /`gist` is one\s+sentence/);
    assert.match(asked, /`gaveUp` to true, with the `reason`/);
  });

  it("carries the gist and nits a container read off the agent's answer", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: "Implemented the thing.",
      tokensUsed: tokenCount(0),
      gist: ticketGist("Add the thing."),
      nits: nits("- one nit"),
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(variant(result, "finished")?.gist, "Add the thing.");
    assert.equal(variant(result, "finished")?.nits, "- one nit");
  });

  it("carries no gist when the agent gave none", async () => {
    const directory = await project();
    const sandbox = testSandbox(agentCommitting([], 0, "implemented the thing"));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(variant(result, "finished")?.gist, undefined);
  });

  it("carries no gist on a run that gave up, even one the agent supplied", async () => {
    const directory = await project();
    const commit = agentCommitting(["one.txt"]);
    const sandbox = testSandbox(async (options) => ({
      ...(await commit(options)),
      failure: "the agent gave up",
      gist: ticketGist("Add the thing."),
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "gave-up");
    assert.equal("gist" in result, false);
  });

  it("carries no nits when the agent listed none", async () => {
    const directory = await project();
    const sandbox = testSandbox(agentCommitting([], 0, "implemented the thing"));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(variant(result, "finished")?.nits, undefined);
  });

  it("carries no nits on a run that gave up, even ones the agent listed", async () => {
    const directory = await project();
    const commit = agentCommitting(["one.txt"]);
    const sandbox = testSandbox(async (options) => ({
      ...(await commit(options)),
      failure: "the agent gave up",
      nits: nits("- one nit"),
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "gave-up");
    assert.equal("nits" in result, false);
  });

  it("takes the clone away and leaves the branch behind", async () => {
    const directory = await project();
    let clone = "";
    const commit = agentCommitting(["one.txt"]);
    const sandbox = testSandbox(async (options) => {
      clone = options.directory;
      return commit(options);
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(await exists(clone), false);
    assert.ok(
      (await branchesIn(directory)).includes(variant(result, "finished")?.branch ?? ""),
    );
  });

  it("takes the clone away even when the agent fails", async () => {
    const directory = await project();
    let clone = "";
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      clone = mounted;
      throw new Error("the agent gave up");
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(await exists(clone), false);
  });

  /**
   * A failed agent is still a run. Throwing here would lose the commits it
   * made before it stopped, what it said about why, and the tokens it spent —
   * and the loop records all three against the project.
   */
  it("reports a failed agent rather than throwing, keeping what it did", async () => {
    const directory = await project();
    const commit = agentCommitting(["one.txt"]);
    const sandbox = testSandbox(async (options) => {
      await commit(options);
      throw new Error("the agent gave up");
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "gave-up");
    assert.match(variant(result, "gave-up")?.reason ?? "", /gave up/);
    assert.match(variant(result, "gave-up")?.output ?? "", /gave up/);
    assert.equal(result.commits.length, 1);
    assert.deepEqual(await branchesIn(directory), [BRANCH, "main"]);
  });

  /**
   * A limit refusal exits non-zero, spends nothing, and would otherwise read
   * exactly like an agent that gave up.
   */
  it("reports a limit refusal apart from a failed agent", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: LIMIT_REFUSAL,
      tokensUsed: tokenCount(0),
      failure: "Command failed: docker run",
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "limit-refused");
    assert.equal(variant(result, "limit-refused")?.words, LIMIT_REFUSAL);
  });

  it("reports a limit refusal even when the CLI exits zero", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: LIMIT_REFUSAL,
      tokensUsed: tokenCount(0),
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(variant(result, "limit-refused")?.words, LIMIT_REFUSAL);
  });

  for (const refusal of [
    "You’ve hit your session limit · resets 1pm (UTC)",
    "You've hit your monthly spend limit · raise it at claude.ai/settings/usage",
    "You've hit your weekly limit · resets Mon 9am (Asia/Jerusalem)",
  ]) {
    it(`reads "${refusal}" as a limit refusal`, async () => {
      const directory = await project();
      const sandbox = testSandbox(async () => ({
        output: refusal,
        tokensUsed: tokenCount(0),
        failure: "Command failed: docker run",
      }));

      const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

      assert.equal(variant(result, "limit-refused")?.words, refusal);
    });
  }

  /**
   * A limit refusal cuts the agent off mid-work: what it had not yet
   * committed would otherwise be lost with the clone. See `Salvage` in
   * CONTEXT.md.
   */
  it("salvages a limit-refused run's uncommitted changes as one commit, and fetches its branch back", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      await writeFile(path.join(mounted, "leftover.txt"), "unfinished\n");
      return { output: LIMIT_REFUSAL, tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "limit-refused");
    const limitRefused = variant(result, "limit-refused");
    assert.equal(limitRefused?.commits.length, 1);
    assert.deepEqual(await branchesIn(directory), [BRANCH, "main"]);
    assert.equal(
      await headOf(directory, BRANCH),
      limitRefused?.commits.at(-1),
    );
    assert.equal(await subjectOf(directory, BRANCH), SALVAGE_COMMIT_MESSAGE);
    assert.ok((await filesOn(directory, BRANCH)).includes("leftover.txt"));
  });

  /**
   * A run can write anywhere in its clone, `.git` included. What it leaves
   * there — a hook, a setting naming a program — must not run on the host
   * while the sandbox inspects, commits or counts the clone's commits.
   */
  for (const [name, settings, attributes] of [
    [
      "a program-naming setting",
      [["core.fsmonitor"], ["core.editor"], ["diff.external"], ["filter.spy.clean", "cat"]],
      "*.txt filter=spy\n",
    ],
    ["a `=` in a subsection name", [["filter.a=b.clean", "cat"]], "*.txt filter=a=b\n"],
    ["a remote's uploadpack and receivepack", [["remote.origin.uploadpack"], ["remote.origin.receivepack"]], ""],
    ["core.alternateRefsCommand and core.gitProxy", [["core.alternateRefsCommand"], ["core.gitProxy"]], ""],
    ["commit.gpgsign", [["commit.gpgsign", "true"]], ""],
  ] as const) {
    it(`salvages a clone carrying a commit hook and ${name} without executing either`, async () => {
      const directory = await project();
      const ran = path.join(await mkdtemp(path.join(tmpdir(), "sandbox-ran-")), "ran");
      const marker = (label: string, passThrough: boolean) =>
        `#!/bin/sh\necho ${label} >> '${ran}'\n${passThrough ? "cat\n" : "exit 0\n"}`;
      const sandbox = testSandbox(async ({ directory: mounted }) => {
        await writeFile(path.join(mounted, "leftover.txt"), "unfinished\n");
        const hook = path.join(mounted, ".git", "hooks", "pre-commit");
        await mkdir(path.dirname(hook), { recursive: true });
        await writeFile(hook, marker("hook", false));
        await chmod(hook, 0o755);
        const program = path.join(mounted, ".git", "program.sh");
        await writeFile(program, marker("program", false));
        await chmod(program, 0o755);
        const filter = path.join(mounted, ".git", "filter.sh");
        await writeFile(filter, marker("filter", true));
        await chmod(filter, 0o755);
        if (attributes !== "") {
          await writeFile(path.join(mounted, ".gitattributes"), attributes);
        }
        for (const [key, value] of settings) {
          const target = value === undefined ? program : value === "cat" ? filter : value;
          await run("git", ["-C", mounted, "config", key, target]);
        }
        return { output: LIMIT_REFUSAL, tokensUsed: tokenCount(0) };
      });

      const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

      assert.equal(result.kind, "limit-refused");
      assert.equal(variant(result, "limit-refused")?.commits.length, 1);
      assert.equal(await subjectOf(directory, BRANCH), SALVAGE_COMMIT_MESSAGE);
      assert.deepEqual(await readdir(path.dirname(ran)), []);
    });
  }

  it("leaves a gitignored file out of a limit-refused run's salvage commit", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      await writeFile(path.join(mounted, ".gitignore"), "ignored.txt\n");
      await writeFile(path.join(mounted, "ignored.txt"), "should not be salvaged\n");
      await writeFile(path.join(mounted, "leftover.txt"), "unfinished\n");
      return { output: LIMIT_REFUSAL, tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    const files = await filesOn(directory, variant(result, "limit-refused")?.branch ?? "");
    assert.ok(files.includes("leftover.txt"));
    assert.ok(files.includes(".gitignore"));
    assert.ok(!files.includes("ignored.txt"));
  });

  it("makes no salvage commit for a limit-refused run that left nothing uncommitted", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: LIMIT_REFUSAL,
      tokensUsed: tokenCount(0),
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "limit-refused");
    assert.equal(variant(result, "limit-refused")?.commits.length, 0);
  });

  /**
   * Only a run stopped before its own agent ended it gets a salvage commit: a
   * limit refusal (above), its own spend ceiling stopping it, or a container
   * that crashed once the agent had started. A run that finished or gave up
   * through its own exit ended on its own terms, and keeps `leftover.txt`
   * uncommitted, exactly as the agent left it.
   */
  for (const [name, mode, expectedCommits, expectedKind] of [
    ["finished", "finished", 1, "finished"],
    ["gave up through its own exit", "gave-up", 1, "gave-up"],
    ["was stopped by its own spend ceiling", "budget-exhausted", 2, "budget-exhausted"],
    ["was stopped by a container that crashed after it started", "crashed", 2, "gave-up"],
  ] as const) {
    it(`makes ${expectedCommits > 1 ? "a salvage commit" : "no salvage commit"} for a run that ${name}`, async () => {
      const directory = await project();
      const commit = agentCommitting(["one.txt"]);
      const sandbox = testSandbox(async (options) => {
        const agent = await commit(options);
        await writeFile(path.join(options.directory, "leftover.txt"), "unfinished\n");
        if (mode === "crashed") {
          throw new Error("the container crashed");
        }
        if (mode === "gave-up") {
          return { ...agent, failure: "the agent gave up" };
        }
        return mode === "budget-exhausted"
          ? {
              ...agent,
              failure: "Command failed: docker run",
              budgetExhausted: BUDGET_EXHAUSTED_JSON_RESULT,
            }
          : agent;
      });

      const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

      assert.equal(result.kind, expectedKind);
      assert.equal(variant(result, expectedKind)?.commits.length, expectedCommits);
    });
  }

  /**
   * A container that crashes after the agent has started leaves the clone
   * just as intact as a limit refusal does: see `Salvage` in CONTEXT.md. The
   * run still reads as `"gave-up"` — the sandbox cannot tell it apart from an
   * agent that gave up on its own once it happens through the same
   * `Container` contract — but its uncommitted work is not dropped with the
   * clone, and its branch still reaches the checkout.
   */
  it("salvages a crashed run's uncommitted changes as one commit, and fetches its branch back", async () => {
    const directory = await project();
    const commit = agentCommitting(["one.txt"]);
    const sandbox = testSandbox(async (options) => {
      await commit(options);
      await writeFile(path.join(options.directory, "leftover.txt"), "unfinished\n");
      throw new Error("the container crashed");
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "gave-up");
    const gaveUp = variant(result, "gave-up");
    assert.equal(gaveUp?.commits.length, 2);
    assert.deepEqual(await branchesIn(directory), [BRANCH, "main"]);
    assert.equal(await headOf(directory, BRANCH), gaveUp?.commits.at(-1));
    assert.equal(await subjectOf(directory, BRANCH), SALVAGE_COMMIT_MESSAGE);
    assert.ok((await filesOn(directory, BRANCH)).includes("leftover.txt"));
  });

  /**
   * `attempt`'s own idle backstop (`watchForStall`) against a container whose
   * API response stalls mid-run: nothing bounds `docker run` on its own, so
   * this is what kills it once its transcript goes quiet for `STALL_TIMEOUT`.
   * Exercised entirely through a fake `Container` that honours `options.signal`
   * the way the real `dockerContainerIn` does — by rejecting once it fires —
   * so none of this needs docker: see `STALL_TIMEOUT`'s own doc comment for
   * why twenty minutes.
   */
  describe("a run whose transcript stalls", () => {
    /**
     * A promise that settles once `body` is actually invoked, and a
     * `Container` wrapping it that settles it — so a test can wait for the
     * real git setup `attempt` does first (a real clone, a real branch) to
     * finish before advancing mocked time, rather than guessing how many
     * event-loop turns that takes.
     */
    function starts(body: Container): { container: Container; started: Promise<void> } {
      let markStarted: () => void = () => {};
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      return {
        started,
        container: (options) => {
          markStarted();
          return body(options);
        },
      };
    }

    /**
     * Enables mocked time, starts a run against `body` on a fresh project,
     * and waits for `body` to actually be invoked — the preamble every test
     * below shares, up to the point each one diverges on what `body` itself
     * does and what it goes on to assert.
     */
    async function stalledRun(
      t: TestContext,
      body: Container,
      onPoll?: () => void,
    ): Promise<{ run: Promise<RunOutcome> }> {
      t.mock.timers.enable({ apis: ["setInterval", "Date"] });
      const directory = await project();
      const { container, started } = starts(body);
      const sandbox = testSandbox(container, undefined, onPoll);

      const run = sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
      await started;
      return { run };
    }

    /** A `Container` that hangs until `options.signal` aborts, then rejects. */
    const hangsUntilKilled: Container = ({ signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new Error("the container was killed")),
          { once: true },
        );
      });

    it("kills a run whose transcript has gone quiet, and reads it as a provider failure naming how long", HANGS, async (t) => {
      const { run } = await stalledRun(t, hangsUntilKilled);
      await advancePastStall(t);

      const result = await boundedByRealTime(run, RUN_DEADLINE);

      assert.equal(result.kind, "provider-failed");
      const words = variant(result, "provider-failed")?.words ?? "";
      assert.match(words, /stalled/);
      assert.match(words, /20 minutes/);
    });

    it("never kills a run whose transcript keeps growing, however long it runs", HANGS, async (t) => {
      let transcriptDir = "";
      let resolveAgent: ((agent: AgentRun) => void) | undefined;
      const { run } = await stalledRun(t, ({ transcriptDirectory, signal }) => {
        transcriptDir = transcriptDirectory;
        return new Promise((resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new Error("the container was killed")),
            { once: true },
          );
          resolveAgent = resolve;
        });
      });

      // Three stretches, each just under the stall window, with the
      // transcript written to between them: total elapsed time comfortably
      // exceeds `STALL_TIMEOUT`, and the run must still not be killed.
      for (let i = 0; i < 3; i++) {
        await writeTranscript(transcriptDir);
        t.mock.timers.tick(STALL_TIMEOUT - 1_000);
        await flushRealIo();
      }

      resolveAgent?.({ output: "", tokensUsed: tokenCount(0) });
      const result = await boundedByRealTime(run, RUN_DEADLINE);

      assert.equal(result.kind, "finished");
    });

    it("still reports the transcript it wrote before going quiet", HANGS, async (t) => {
      let written = "";
      const wrote = gate();
      const poll = pollSignal();
      const { run } = await stalledRun(
        t,
        async ({ transcriptDirectory, signal }) => {
          // The gate opens even if the write itself rejects, so a failure
          // there surfaces as this test's own failure below rather than
          // leaving `wrote.opened` — and everything waiting on it — hanging
          // forever (#1020).
          try {
            written = await writeTranscript(transcriptDirectory);
          } finally {
            wrote.open();
          }
          return new Promise((_, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new Error("the container was killed")),
              { once: true },
            );
          });
        },
        poll.onPoll,
      );
      // `started` (inside `stalledRun`) settles as soon as `container` is
      // invoked, before this body's own `await writeTranscript(...)` above
      // has landed on the real filesystem. Advancing mocked time off the back
      // of `started` alone would let ticking begin while that write is still
      // in flight, on a slow enough runner — wait for the write itself to say
      // it is done instead. Raced against `run` too, so a write that rejects
      // (settling `run` on its own) does not leave this waiting forever.
      await Promise.race([wrote.opened, run]);
      await advanceUntilSettled(t, run, poll);

      const result = await boundedByRealTime(run, RUN_DEADLINE);

      assert.equal(result.kind, "provider-failed");
      assert.equal(variant(result, "provider-failed")?.transcript, written);
    });

    /**
     * `dockerContainerIn`'s own half of the backstop kills the container and
     * only then lets its promise settle — see its own doc comment — so
     * `withThrowawayClone`'s `rm` (awaited after `attempt` returns) can never
     * run while the container is still bind-mounting the clone. A fake
     * `Container` whose own "kill" takes a moment stands in for that here.
     */
    it("keeps the clone until the container is confirmed gone, even when killing it takes a moment", HANGS, async (t) => {
      let clone = "";
      const { run } = await stalledRun(t, ({ directory: mounted, signal }) => {
        clone = mounted;
        return new Promise((_, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              setTimeout(() => reject(new Error("the container was killed")), 100);
            },
            { once: true },
          );
        });
      });
      await advancePastStall(t);

      assert.equal(
        await exists(clone),
        true,
        "the abort fired, but the container's own kill has not settled yet",
      );

      await boundedByRealTime(run, RUN_DEADLINE);

      assert.equal(await exists(clone), false);
    });

    it("watches runs side by side, killing only the one whose transcript stalls", HANGS, async (t) => {
      t.mock.timers.enable({ apis: ["setInterval", "Date"] });
      const directory = await project();
      const HEALTHY_TICKET: Ticket = {
        ...TICKET,
        number: issueNumber(8),
        title: "A second ticket, run alongside the first",
      };

      let healthyTranscriptDir = "";
      let resolveHealthy: ((agent: AgentRun) => void) | undefined;
      const stallingStarted = gate();
      const healthyStarted = gate();

      // Dispatched on which ticket's prompt this is, since both runs share
      // one sandbox and so one `Container` — a fake standing in for two
      // different real containers running side by side.
      const container: Container = (options) => {
        if (options.prompt.includes(`#${HEALTHY_TICKET.number} `)) {
          healthyTranscriptDir = options.transcriptDirectory;
          healthyStarted.open();
          return new Promise((resolve, reject) => {
            options.signal.addEventListener(
              "abort",
              () => reject(new Error("the healthy run was killed")),
              { once: true },
            );
            resolveHealthy = resolve;
          });
        }
        stallingStarted.open();
        return new Promise((_, reject) => {
          options.signal.addEventListener(
            "abort",
            () => reject(new Error("the stalled run was killed")),
            { once: true },
          );
        });
      };
      const sandbox = testSandbox(container);

      const stallingRun = sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
      const healthyRun = sandbox.run({ image: TEST_IMAGE,
        ticket: HEALTHY_TICKET,
        checkout: directory,
        spendCeiling: CEILING,
      });
      await Promise.all([stallingStarted.opened, healthyStarted.opened]);

      // The healthy run's own transcript keeps growing across the same
      // stretch the stalled one sits quiet in — proof each run watches its
      // own transcript, not a clock the sandbox shares between them.
      for (let i = 0; i < 3; i++) {
        await writeTranscript(healthyTranscriptDir);
        t.mock.timers.tick(STALL_TIMEOUT - 1_000);
        await flushRealIo();
      }

      const stalled = await boundedByRealTime(stallingRun, RUN_DEADLINE);
      assert.equal(stalled.kind, "provider-failed");

      resolveHealthy?.({ output: "", tokensUsed: tokenCount(0) });
      const healthy = await boundedByRealTime(healthyRun, RUN_DEADLINE);
      assert.equal(healthy.kind, "finished");
    });

    it("leaves no timer behind once a run ends normally", HANGS, async (t) => {
      t.mock.timers.enable({ apis: ["setInterval", "Date"] });
      const clearIntervalCalls = t.mock.method(globalThis, "clearInterval");
      const directory = await project();
      const { container, started } = starts(async () => ({ output: "", tokensUsed: tokenCount(0) }));
      const sandbox = testSandbox(container);

      const run = sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
      await started;
      const result = await boundedByRealTime(run, RUN_DEADLINE);

      assert.equal(result.kind, "finished");
      assert.equal(clearIntervalCalls.mock.callCount(), 1);
    });
  });

  it("reports a failure while salvaging as the sandbox's own failure, keeping the spend", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      await writeFile(path.join(mounted, "leftover.txt"), "unfinished\n");
      // The clone itself is gone by the time the salvage commit is
      // attempted, so `git status` — the salvage's own first step — is what
      // fails.
      await rm(mounted, { recursive: true, force: true });
      return { output: LIMIT_REFUSAL, tokensUsed: tokenCount(7_000) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "sandbox-failed");
    assert.equal(variant(result, "sandbox-failed")?.tokensUsed, tokenCount(7_000));
    assert.notEqual(variant(result, "sandbox-failed")?.reason, "");
  });

  it("does not mistake a failed agent that quoted the limit for one refused by it", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: `The tests would not go green. The CLI says, on a spent limit:\n${LIMIT_REFUSAL}`,
      tokensUsed: tokenCount(1_000),
      failure: "Command failed: docker run",
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "gave-up");
    assert.equal(variant(result, "gave-up")?.reason, "Command failed: docker run");
  });

  it("does not mistake a finished agent that mentions the limit for one refused by it", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: `Implemented the stand-down. The CLI says:\n${LIMIT_REFUSAL}`,
      tokensUsed: tokenCount(1_000),
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "finished");
  });

  it("reports a provider failure apart from an agent that gave up", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => PROVIDER_FAILED_RUN);

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "provider-failed");
    assert.equal(
      variant(result, "provider-failed")?.words,
      PROVIDER_FAILURE_JSON_RESULT,
    );
  });

  it("does not mistake a finished agent that quotes an API error part-way through for a provider failure", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: `Implemented the retry. The CLI once said:\n${PROVIDER_FAILURE_PROSE}`,
      tokensUsed: tokenCount(1_000),
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "finished");
  });

  it("does not mistake a clean exit for a provider failure, whatever its output opens with", async () => {
    const directory = await project();
    // A container's own `AgentRun` can carry `providerFailure` without the
    // agent having exited non-zero — `readAgentRun` sets it off `stdout`
    // alone, before the exit code is known. `endingOf` is what must not read
    // that as a provider failure unless `failure` says the CLI exited
    // non-zero too.
    const sandbox = testSandbox(async () => ({
      output: PROVIDER_FAILURE_PROSE,
      tokensUsed: tokenCount(1_000),
      providerFailure: PROVIDER_FAILURE_PROSE,
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "finished");
  });

  it("reports a spend-ceiling ending apart from an agent that gave up", async () => {
    const directory = await project();
    const sandbox = containerSandbox(async () => ({
      output: BUDGET_EXHAUSTED_JSON_RESULT,
      tokensUsed: tokenCount(0),
      failure: "Command failed: docker run",
      budgetExhausted: BUDGET_EXHAUSTED_JSON_RESULT,
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "budget-exhausted");
    assert.equal(
      variant(result, "budget-exhausted")?.words,
      BUDGET_EXHAUSTED_JSON_RESULT,
    );
  });

  it("does not mistake a clean exit for a spend-ceiling ending, whatever it carries", async () => {
    const directory = await project();
    // As the provider-failure case above: `endingOf` must not read
    // `budgetExhausted` as a spend-ceiling ending unless `failure` says the
    // CLI exited non-zero too.
    const sandbox = containerSandbox(async () => ({
      output: BUDGET_EXHAUSTED_JSON_RESULT,
      tokensUsed: tokenCount(1_000),
      budgetExhausted: BUDGET_EXHAUSTED_JSON_RESULT,
    }));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "finished");
  });

  /**
   * A spend-ceiling ending cuts the agent off mid-work, exactly as a limit
   * refusal does: what it had not yet committed would otherwise be lost with
   * the clone. See `Salvage` in CONTEXT.md.
   */
  it("salvages a budget-exhausted run's uncommitted changes as one commit, and fetches its branch back", async () => {
    const directory = await project();
    const sandbox = containerSandbox(async ({ directory: mounted }) => {
      await writeFile(path.join(mounted, "leftover.txt"), "unfinished\n");
      return {
        output: BUDGET_EXHAUSTED_JSON_RESULT,
        tokensUsed: tokenCount(0),
        failure: "Command failed: docker run",
        budgetExhausted: BUDGET_EXHAUSTED_JSON_RESULT,
      };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "budget-exhausted");
    const budgetExhausted = variant(result, "budget-exhausted");
    assert.equal(budgetExhausted?.commits.length, 1);
    assert.deepEqual(await branchesIn(directory), [BRANCH, "main"]);
    assert.equal(
      await headOf(directory, BRANCH),
      budgetExhausted?.commits.at(-1),
    );
    assert.equal(await subjectOf(directory, BRANCH), SALVAGE_COMMIT_MESSAGE);
    assert.ok((await filesOn(directory, BRANCH)).includes("leftover.txt"));
  });

  it("reports a model refusal apart from an agent that gave up", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: MODEL_REFUSAL_WORDS,
      tokensUsed: tokenCount(0),
      failure: "Command failed: docker run",
      modelRefused: MODEL_REFUSAL_WORDS,
    }));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("this-model-does-not-exist-xyz"),
    });

    assert.equal(result.kind, "model-refused");
    assert.deepEqual(variant(result, "model-refused")?.refusal, {
      model: modelName("this-model-does-not-exist-xyz"),
      words: MODEL_REFUSAL_WORDS,
    });
  });

  it("does not read a model refusal when the request named no model", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: MODEL_REFUSAL_WORDS,
      tokensUsed: tokenCount(0),
      failure: `the command exited with code 1: ${MODEL_REFUSAL_STDERR.trim()}`,
      modelRefused: MODEL_REFUSAL_WORDS,
    }));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(result.kind, "gave-up");
    assert.equal(
      variant(result, "gave-up")?.reason,
      `the command exited with code 1: ${MODEL_REFUSAL_STDERR.trim()}`,
    );
  });

  /**
   * Not merely a runtime check: `Sandbox.run` is overloaded so that a call
   * naming no model resolves to the overload whose `RunOutcome` excludes
   * `"model-refused"` outright — there is no such case left to read, so
   * `run.refusal` does not typecheck at all once `model` is confirmed absent.
   */
  it("excludes the model-refused variant from its type for a run given no model", async () => {
    const directory = await project();
    const sandbox = testSandbox(agentCommitting([]));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    // @ts-expect-error a run given no model can never come back model-refused
    if (result.kind === "model-refused") {
      assert.fail("unreachable: excluded from the overload's own return type");
    }
  });

  /**
   * The line the loop reads a failure's kind off. A container that never
   * started the agent has no commits, output or spend to keep, and reporting it
   * as a run would tell the ticket its agent gave up.
   */
  it("rejects, rather than reporting a failed agent, when the agent never ran", async () => {
    const directory = await project();
    let clone = "";
    let transcriptDirectory = "";
    const sandbox = testSandbox(async ({ directory: mounted, transcriptDirectory: seen }) => {
      clone = mounted;
      transcriptDirectory = seen;
      throw new AgentNeverRan("docker is not running");
    });

    await assert.rejects(
      sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      /docker is not running/,
    );
    assert.equal(await exists(clone), false);
    assert.deepEqual(await branchesIn(directory), ["main"]);
    // A container that never reached the CLI never wrote into its transcript
    // directory either, so nothing is left behind for it — unlike a
    // transcript directory a run actually used, which is kept forever.
    assert.equal(await exists(transcriptDirectory), false);
  });

  it("refuses to start an agent that has no credential to sign in with", async (t) => {
    const directory = await project();
    const token = process.env["CLAUDE_CODE_OAUTH_TOKEN"];
    delete process.env["CLAUDE_CODE_OAUTH_TOKEN"];
    t.after(() => {
      if (token !== undefined) {
        process.env["CLAUDE_CODE_OAUTH_TOKEN"] = token;
      }
    });

    // The real container, which asks before it ever reaches docker — so this
    // needs no docker to run, and would pass the same with it.
    await assert.rejects(
      testSandbox().run({ image: TEST_IMAGE,
        ticket: TICKET,
        checkout: directory,
        spendCeiling: CEILING,
      }),
      (error: Error) =>
        error instanceof AgentNeverRan &&
        /CLAUDE_CODE_OAUTH_TOKEN/.test(error.message),
    );
  });

  it("gives a ticket that comes round again a branch of its own", async () => {
    const directory = await project();
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const first = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
    const second = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(variant(first, "finished")?.branch, BRANCH);
    assert.equal(variant(second, "finished")?.branch, `${BRANCH}-2`);
    assert.deepEqual(await branchesIn(directory), [
      BRANCH,
      `${BRANCH}-2`,
      "main",
    ]);
  });

  /**
   * Fetching a finished agent's branch back into the checkout is the last
   * thing a run does, and the one still able to fail once the agent has
   * already spent tokens. That spend must not be lost the way a rejection
   * would lose it — see `RunSandboxFailed`.
   */
  it("returns the agent's spend as a sandbox failure, rather than losing it to a rejection, when fetching its branch back into the checkout fails", async () => {
    const directory = await project();
    const sandbox = testSandbox(async (options) => {
      const agent = await agentCommitting(["one.txt"], 42_000)(options);
      // The checkout the fetch would land in is gone by the time the agent
      // hands back, so the fetch — the only git step left — is what fails.
      await rm(directory, { recursive: true, force: true });
      return agent;
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "sandbox-failed");
    assert.equal(variant(result, "sandbox-failed")?.tokensUsed, tokenCount(42_000));
    assert.notEqual(variant(result, "sandbox-failed")?.reason, "");
  });

  it("runs agents side by side on one checkout", HANGS, async () => {
    const directory = await project();
    const held = heldAgents(2, agentCommitting(["one.txt"]));
    const sandbox = testSandbox(held.container);

    const runs = Promise.all([
      sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      sandbox.run({ image: TEST_IMAGE,
        ticket: { ...TICKET, number: issueNumber(8), title: "Another" },
        checkout: directory,
        spendCeiling: CEILING,
      }),
    ]);
    // Never settles if the second agent waits for the first to finish.
    await held.allInProgress;
    held.release();
    await runs;
  });

  /**
   * A branch reaches the checkout only when its run is fetched back, so a
   * second run choosing a name while the first is still in progress sees no
   * branch there yet — and must not be handed the same name.
   */
  it("gives runs of one ticket in progress at once a branch each", HANGS, async () => {
    const directory = await project();
    const held = heldAgents(2, agentCommitting(["one.txt"]));
    const sandbox = testSandbox(held.container);

    const runs = Promise.all([
      sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    ]);
    await held.allInProgress;
    held.release();
    const finished = (await runs).map((result) => variant(result, "finished"));

    assert.deepEqual(
      finished.map((result) => result?.branch).sort(),
      [BRANCH, `${BRANCH}-2`],
    );
    assert.deepEqual(await branchesIn(directory), [
      BRANCH,
      `${BRANCH}-2`,
      "main",
    ]);
    for (const result of finished) {
      assert.equal(await headOf(directory, result?.branch ?? ""), result?.commits.at(-1));
    }
  });

  it("waits for the checkout lock before cloning, and only on its own checkout", async () => {
    const directory = await project();
    const elsewhere = await project();
    const cloned: string[] = [];
    const sandbox = testSandbox(async (options) => {
      cloned.push(options.directory);
      return { output: "", tokensUsed: tokenCount(0) };
    });
    const lock = gate();
    const holding = withCheckoutLock(directory, () => lock.opened);

    const waiting = sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: elsewhere, spendCeiling: CEILING });

    assert.equal(cloned.length, 1, "the run on the locked checkout cloned it anyway");
    lock.open();
    await holding;
    await waiting;
    assert.equal(cloned.length, 2);
  });

  /**
   * The agent itself takes the lock before it hands back, so the lock is held
   * before the run can reach its fetch. A whole run on another checkout —
   * clone, agent, fetch back — then has to finish first: far more git than the
   * locked run has left before its fetch, so a fetch that ignored the lock
   * would have landed by then.
   */
  it("waits for the checkout lock before fetching its branch back, and only on its own checkout", HANGS, async () => {
    const directory = await project();
    const elsewhere = await project();
    const lock = gate();
    let holding: Promise<void> | undefined;
    const commit = agentCommitting(["one.txt"]);
    const sandbox = testSandbox(async (options) => {
      const agent = await commit(options);
      holding = withCheckoutLock(directory, () => lock.opened);
      return agent;
    });
    let settled = false;

    const running = sandbox
      .run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING })
      .finally(() => {
        settled = true;
      });
    const other = await testSandbox(agentCommitting(["two.txt"])).run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: elsewhere,
      spendCeiling: CEILING,
    });

    assert.deepEqual(await branchesIn(elsewhere), [variant(other, "finished")?.branch, "main"]);
    assert.equal(settled, false, "the run finished while its checkout was locked");
    assert.deepEqual(await branchesIn(directory), ["main"]);
    lock.open();
    await holding;
    const result = await running;
    assert.deepEqual(await branchesIn(directory), [variant(result, "finished")?.branch, "main"]);
  });

  /**
   * Fails a git step taken under the lock: every name the ticket may have is
   * already a branch, so choosing one throws while the lock is held.
   */
  it("leaves the checkout free for the next run when a step under the lock fails", HANGS, async () => {
    const directory = await project();
    const names = [BRANCH, ...Array.from({ length: 9 }, (_, i) => `${BRANCH}-${i + 2}`)];
    for (const name of names) {
      await run("git", ["-C", directory, "branch", name]);
    }
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    await assert.rejects(
      sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      /already has 10 branches/,
    );
    await run("git", ["-C", directory, "branch", "--delete", ...names]);

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(variant(result, "finished")?.branch, BRANCH);
    assert.deepEqual(await branchesIn(directory), [BRANCH, "main"]);
  });
});

/** The name a salvage branch left behind by an earlier run that stopped before it could finish carries in these tests. */
const SALVAGE_BRANCH = branch(`${BRANCH}-2`);

/**
 * Leaves `name` in `directory` as the salvage of an earlier run that stopped
 * before it could finish would:
 * branched off `main`, carrying one commit marked as `SALVAGE_COMMIT_MESSAGE`
 * — see `Salvage` in CONTEXT.md. Leaves the checkout back on `main`, exactly
 * as a real run's clone is fetched into an otherwise-untouched checkout.
 */
async function leaveSalvageBranch(directory: string, name: Branch): Promise<void> {
  await run("git", ["-C", directory, "branch", name, "main"]);
  await run("git", ["-C", directory, "checkout", name]);
  await writeFile(path.join(directory, "salvaged.txt"), "salvaged\n");
  await run("git", ["-C", directory, "add", "."]);
  await run("git", ["-C", directory, "commit", "--message", SALVAGE_COMMIT_MESSAGE]);
  await run("git", ["-C", directory, "checkout", "main"]);
}

describe("containerSandbox.run salvage", () => {
  it("resumes an existing salvage branch instead of a suffixed new one", async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    assert.equal(variant(result, "finished")?.branch, SALVAGE_BRANCH);
    assert.deepEqual(await branchesIn(directory), [SALVAGE_BRANCH, "main"]);
  });

  it("carries the salvage's own commits on a resumed run, not only what this run adds", async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    const salvageCommit = await headOf(directory, SALVAGE_BRANCH);
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    const finished = variant(result, "finished");
    assert.equal(finished?.commits.length, 2);
    assert.equal(finished?.commits[0], salvageCommit);
    assert.equal(await subjectOf(directory, SALVAGE_BRANCH), "Add one.txt");
  });

  it("names the salvage's own commits as already on a resumed run's branch", async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    const salvageCommit = await headOf(directory, SALVAGE_BRANCH);

    const resumed = await testSandbox(agentCommitting(["one.txt"])).run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    assert.deepEqual(variant(resumed, "finished")?.resumedCommits, [salvageCommit]);
  });

  it("names none as already on a fresh run's branch", async () => {
    const fresh = await testSandbox(agentCommitting(["two.txt"])).run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: await project(),
      spendCeiling: CEILING,
    });

    assert.equal(variant(fresh, "finished")?.resumedCommits, undefined);
  });

  it("names the salvage's own commits as already on a resumed limit-refused run's branch", async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    const salvageCommit = await headOf(directory, SALVAGE_BRANCH);
    const sandbox = testSandbox(async () => ({
      output: LIMIT_REFUSAL,
      tokensUsed: tokenCount(0),
      failure: "Command failed: docker run",
    }));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    const refused = variant(result, "limit-refused");
    assert.deepEqual(refused?.commits, [salvageCommit]);
    assert.deepEqual(refused?.resumedCommits, [salvageCommit]);
  });

  it("still yields a handover for a resumed run that adds no commits of its own", async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    const salvageCommit = await headOf(directory, SALVAGE_BRANCH);
    const sandbox = testSandbox(agentCommitting([]));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    const finished = variant(result, "finished");
    assert.deepEqual(finished?.commits, [salvageCommit]);
    assert.equal(finished?.branch, SALVAGE_BRANCH);
  });

  it("updates the salvage branch in place rather than fetching back under a new name", async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    assert.deepEqual(await branchesIn(directory), [SALVAGE_BRANCH, "main"]);
    assert.equal(
      await headOf(directory, SALVAGE_BRANCH),
      variant(result, "finished")?.commits.at(-1),
    );
  });

  it("updates the salvage branch in place even when the agent reworks its possibly-broken last commit", async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    const sandbox = testSandbox(async ({ directory: cloneDirectory }) => {
      await identify(cloneDirectory);
      await writeFile(
        path.join(cloneDirectory, "salvaged.txt"),
        "reworked\n",
      );
      await run("git", ["-C", cloneDirectory, "add", "."]);
      await run("git", [
        "-C",
        cloneDirectory,
        "commit",
        "--amend",
        "--message",
        "Reworked salvage",
      ]);
      return { output: "", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    assert.equal(variant(result, "finished")?.branch, SALVAGE_BRANCH);
    assert.deepEqual(await branchesIn(directory), [SALVAGE_BRANCH, "main"]);
    assert.equal(await subjectOf(directory, SALVAGE_BRANCH), "Reworked salvage");
  });

  it("starts fresh instead of resuming a salvage branch the project checkout currently has checked out", async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    const salvageCommit = await headOf(directory, SALVAGE_BRANCH);
    await run("git", ["-C", directory, "checkout", SALVAGE_BRANCH]);
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    assert.equal(variant(result, "finished")?.branch, BRANCH);
    assert.equal(await headOf(directory, SALVAGE_BRANCH), salvageCommit);
  });

  it("starts fresh, without error, when the named salvage branch is missing from the checkout", async () => {
    const directory = await project();
    const sandbox = testSandbox(agentCommitting(["one.txt"]));

    const result = await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    assert.equal(variant(result, "finished")?.branch, BRANCH);
    assert.deepEqual(await branchesIn(directory), [BRANCH, "main"]);
  });

  it("tells a resumed run's agent to continue the salvaged work and warns its last commit may be broken", async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      salvageBranch: SALVAGE_BRANCH,
    });

    assert.match(asked, /earlier run on this ticket stopped before its own agent ended it/);
    assert.match(asked, /Continue that work rather than starting over/);
    assert.match(asked, /possibly-broken commit made by the sandbox/);
  });

  it("says nothing about an earlier run that stopped before it could finish, and picks a branch the ordinary way, when no salvage branch is named", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.doesNotMatch(asked, /earlier run on this ticket stopped before its own agent ended it/);
    assert.doesNotMatch(asked, /Continue that work rather than starting over/);
    assert.equal(variant(result, "finished")?.branch, BRANCH);
  });

  it("reserves a resumed salvage branch, so two runs in progress at once do not both resume it", HANGS, async () => {
    const directory = await project();
    await leaveSalvageBranch(directory, SALVAGE_BRANCH);
    const held = heldAgents(2, agentCommitting(["one.txt"]));
    const sandbox = testSandbox(held.container);

    const runs = Promise.all([
      sandbox.run({ image: TEST_IMAGE,
        ticket: TICKET,
        checkout: directory,
        spendCeiling: CEILING,
        salvageBranch: SALVAGE_BRANCH,
      }),
      sandbox.run({ image: TEST_IMAGE,
        ticket: TICKET,
        checkout: directory,
        spendCeiling: CEILING,
        salvageBranch: SALVAGE_BRANCH,
      }),
    ]);
    await held.allInProgress;
    held.release();
    const finished = (await runs).map((result) => variant(result, "finished"));

    assert.deepEqual(
      finished.map((result) => result?.branch).sort(),
      [BRANCH, SALVAGE_BRANCH].sort(),
    );
  });
});

describe("transcript", () => {
  allowFileSubmodules();

  it("hands the container a fresh, empty directory to write its session transcript into", async () => {
    const directory = await project();
    const seen: string[] = [];
    const foundInside: string[][] = [];
    const sandbox = testSandbox(async ({ transcriptDirectory }) => {
      seen.push(transcriptDirectory);
      // Read before anything is written into it: a directory that was never
      // created, or one reused from an earlier run, would still pass a bare
      // "is it defined and absolute" check — only this pins "fresh".
      foundInside.push(await readdir(transcriptDirectory));
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.ok(path.isAbsolute(seen[0] ?? ""));
    assert.deepEqual(foundInside[0], []);
  });

  it("makes the transcript directory under transcripts/ in the manager home, not the system temp directory", async () => {
    const directory = await project();
    const home = await tempHome("container-sandbox-home");
    const seen: string[] = [];
    const sandbox = containerSandbox(async ({ transcriptDirectory }) => {
      seen.push(transcriptDirectory);
      return { output: "", tokensUsed: tokenCount(0) };
    }, undefined, home);

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(path.dirname(seen[0] ?? ""), path.join(home, TRANSCRIPTS_DIRECTORY));
  });

  it("keeps transcripts under MANAGER_HOME by default, when no home is given", async () => {
    const directory = await project();
    const seen: string[] = [];
    const sandbox = containerSandbox(async ({ transcriptDirectory }) => {
      seen.push(transcriptDirectory);
      return { output: "", tokensUsed: tokenCount(0) };
    });

    try {
      await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

      assert.equal(
        path.dirname(seen[0] ?? ""),
        path.join(MANAGER_HOME, TRANSCRIPTS_DIRECTORY),
      );
    } finally {
      await rm(path.join(MANAGER_HOME, TRANSCRIPTS_DIRECTORY), {
        recursive: true,
        force: true,
      });
    }
  });

  it("reports the transcript a finished run's container wrote", async () => {
    const directory = await project();
    let written = "";
    const sandbox = testSandbox(async ({ transcriptDirectory }) => {
      written = await writeTranscript(transcriptDirectory);
      return { output: "", tokensUsed: tokenCount(0) };
    });

    // `attempt` finds the file itself, off disk, rather than trusting
    // whatever `AgentRun` a container hands back — exactly as it must for
    // the real container, which has no way to name the file it wrote either.
    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(variant(result, "finished")?.transcript, written);
    assert.ok(await exists(written));
  });

  it("gives two runs in progress at once separate transcript directories", async () => {
    const directory = await project();
    const held = heldAgents(2, async ({ transcriptDirectory }) => {
      await writeTranscript(transcriptDirectory);
      return { output: "", tokensUsed: tokenCount(0) };
    });
    const sandbox = testSandbox(held.container);

    const first = sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
    const second = sandbox.run({ image: TEST_IMAGE,
      ticket: { ...TICKET, number: issueNumber(8) },
      checkout: directory,
      spendCeiling: CEILING,
    });
    await held.allInProgress;
    held.release();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    const firstTranscript = variant(firstResult, "finished")?.transcript;
    const secondTranscript = variant(secondResult, "finished")?.transcript;
    assert.notEqual(firstTranscript, undefined);
    assert.notEqual(secondTranscript, undefined);
    assert.notEqual(firstTranscript, secondTranscript);
  });

  it("hands a reviewer a clone with each submodule's files at the pinned commit", async () => {
    const directory = await project();
    await addSubmodule(directory);
    let seen: string | undefined;
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      seen = await readFile(path.join(mounted, "latex", "main.tex"), "utf8").catch(() => undefined);
      return { output: "posted", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(seen, "paper\n");
  });

  it("refuses a review when a submodule cannot be populated", async () => {
    const directory = await project();
    const remote = await addSubmodule(directory);
    await forgetSubmodule(directory);
    await rm(remote, { recursive: true });
    let started = false;
    const sandbox = testSandbox(async () => {
      started = true;
      return { output: "posted", tokensUsed: tokenCount(0) };
    });

    await assert.rejects(
      sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING }),
      /latex/,
    );
    assert.equal(started, false);
  });

  it("still gives a reviewer, mounted read-only, a writable transcript location", async () => {
    const directory = await project();
    let mount: Mount | undefined;
    const sandbox = testSandbox(async (options) => {
      mount = options.mount;
      // Written, not merely asserted absolute: a reviewer's read-only clone
      // mount must not have also made this one read-only.
      await writeTranscript(options.transcriptDirectory);
      return { output: "posted", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(mount, "ro");
    assert.notEqual(variant(result, "finished")?.transcript, undefined);
  });

  it("populates the submodules the pull request's head pins, which the checkout's own commit does not", async () => {
    const { directory, hosted } = await hostedProject();
    await pullRequestPinningSubmodule(hosted);
    let seen: string | undefined;
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      seen = await readFile(path.join(mounted, "latex", "main.tex"), "utf8").catch(() => undefined);
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);

    assert.equal(seen, "paper\n");
  });

  it("refuses a pull-request run when a submodule its head pins cannot be populated", async () => {
    const { directory, hosted } = await hostedProject();
    const remote = await pullRequestPinningSubmodule(hosted);
    await rm(remote, { recursive: true });
    let started = false;
    const sandbox = testSandbox(async () => {
      started = true;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await assert.rejects(rebaseOn(sandbox, directory), /latex/);
    assert.equal(started, false);
  });

  it("asks an apply-review run and a rebase run to name a moved branch head in the branchMoved field", async () => {
    const { directory } = await hostedProject();
    const asked: string[] = [];
    const sandbox = testSandbox(async ({ prompt }) => {
      asked.push(prompt);
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);
    await rebaseOn(sandbox, directory);

    assert.equal(asked.length, 2);
    for (const prompt of asked) {
      assert.match(prompt, /set `branchMoved` in your\s+structured answer/);
    }
    assert.ok("branchMoved" in RUN_ANSWER_SCHEMA.properties);
  });

  it("reports the transcript an apply-review run's container wrote", async () => {
    const { directory } = await hostedProject();
    let written = "";
    const sandbox = testSandbox(async ({ transcriptDirectory }) => {
      written = await writeTranscript(transcriptDirectory);
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    const result = await applyReviewOn(sandbox, directory);

    assert.equal(variant(result, "finished")?.transcript, written);
  });

  it("reports the transcript a rebase run's container wrote", async () => {
    const { directory } = await hostedProject();
    let written = "";
    const sandbox = testSandbox(async ({ transcriptDirectory }) => {
      written = await writeTranscript(transcriptDirectory);
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    const result = await rebaseOn(sandbox, directory);

    assert.equal(variant(result, "finished")?.transcript, written);
  });
});

describe("discoveries", () => {
  it("hands the container a fresh, empty directory to write discoveries into", async () => {
    const directory = await project();
    const seen: string[] = [];
    const foundInside: string[][] = [];
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      seen.push(discoveriesDirectory);
      foundInside.push(await readdir(discoveriesDirectory));
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.ok(path.isAbsolute(seen[0] ?? ""));
    assert.deepEqual(foundInside[0], []);
  });

  it("makes the discoveries directory under discoveries/ in the manager home, beside transcripts/", async () => {
    const directory = await project();
    const home = await tempHome("container-sandbox-home");
    const seen: string[] = [];
    const sandbox = containerSandbox(async ({ discoveriesDirectory }) => {
      seen.push(discoveriesDirectory);
      return { output: "", tokensUsed: tokenCount(0) };
    }, undefined, home);

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(path.dirname(seen[0] ?? ""), path.join(home, DISCOVERIES_DIRECTORY));
  });

  it("carries the discoveries a finished run's agent filed, in the order it wrote them", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      // Written out of write order, on purpose: the filename's own counter,
      // not the write itself, is what `readDiscoveries` must order by.
      await writeDiscovery(
        discoveriesDirectory,
        { kind: "suggestion", title: "Add a retry", body: "Would have added retries myself." },
        "2.json",
      );
      await writeDiscovery(
        discoveriesDirectory,
        { kind: "clarification", title: "Read as opt-in", body: "The ticket never says default on." },
        "1.json",
      );
      return { output: "", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.deepEqual(variant(result, "finished")?.discoveries, [
      { kind: "clarification", title: "Read as opt-in", body: "The ticket never says default on." },
      { kind: "suggestion", title: "Add a retry", body: "Would have added retries myself." },
    ]);
    assert.equal(variant(result, "finished")?.discoveriesDropped, 0);
  });

  it("carries a discovery's ready flag through from the file on disk", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      await writeDiscovery(
        discoveriesDirectory,
        {
          kind: "suggestion",
          title: "Add a retry",
          body: "Would have added retries myself.",
          ready: true,
        },
        "1.json",
      );
      return { output: "", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(variant(result, "finished")?.discoveries?.[0]?.ready, true);
  });

  it("drops an undeclared key a discovery file on disk carries, rather than passing it through", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      await writeDiscovery(
        discoveriesDirectory,
        {
          kind: "clarification",
          title: "Read as opt-in",
          body: "The ticket never says default on.",
          extra: "not part of Discovery",
        },
        "1.json",
      );
      return { output: "", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.deepEqual(variant(result, "finished")?.discoveries, [
      { kind: "clarification", title: "Read as opt-in", body: "The ticket never says default on." },
    ]);
  });

  it("carries a discovery written to disk through to the routed ticket with every field intact", async () => {
    const directory = await project();
    const tracker = new FakeIssueTracker();
    const target = tracker.addEligibleTicket(TICKET.repo, {
      number: TICKET.number,
      title: TICKET.title,
    });
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      await writeDiscovery(
        discoveriesDirectory,
        {
          kind: "suggestion",
          title: "Add a retry",
          body: AGENT_BRIEF_BODY,
          ready: true,
        },
        "1.json",
      );
      return { output: "implemented the thing", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: target, checkout: directory, spendCeiling: CEILING });
    const finished = variant(result, "finished");
    assert.equal(finished?.discoveriesDropped, 0);

    const routed = await routeRunDiscoveries(
      tracker,
      target,
      finished?.discoveries,
      finished?.discoveriesDropped,
    );

    const filed = routed?.routing.filed[0];
    assert.equal(filed?.action, "discovered-ticket");
    const discoveredTicket = tracker.discoveredTickets[0];
    assert.equal(discoveredTicket?.title, "Add a retry");
    assert.ok(discoveredTicket?.body.includes(AGENT_BRIEF_BODY));
    assert.equal(discoveredTicket?.blocking, false);
    assert.equal(discoveredTicket?.ticket.readyDiscovery, true);
  });

  it("keeps a discovery whose ready field is malformed, treating it as not ready rather than dropping it", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      await writeDiscovery(
        discoveriesDirectory,
        { kind: "correction", title: "Wrong ticket", body: "This is already built.", ready: "true" },
        "1.json",
      );
      return { output: "could not proceed", tokensUsed: tokenCount(0), failure: "no permission" };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "gave-up");
    assert.deepEqual(variant(result, "gave-up")?.discoveries, [
      { kind: "correction", title: "Wrong ticket", body: "This is already built." },
    ]);
  });

  it("reports an empty list, not an error, when the agent filed no discoveries", async () => {
    const directory = await project();
    const sandbox = testSandbox(agentCommitting([]));

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.deepEqual(variant(result, "finished")?.discoveries, []);
    assert.equal(variant(result, "finished")?.discoveriesDropped, 0);
  });

  it("drops and counts a file that is not valid JSON, and one of an unknown kind, leaving the run's outcome otherwise unchanged", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      await writeDiscovery(
        discoveriesDirectory,
        { kind: "correction", title: "Wrong ticket", body: "This is already built." },
        "1.json",
      );
      await writeDiscovery(discoveriesDirectory, "not json at all", "2.json");
      await writeDiscovery(
        discoveriesDirectory,
        { kind: "observation", title: "x", body: "y" },
        "3.json",
      );
      return { output: "implemented the thing", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "finished");
    assert.deepEqual(variant(result, "finished")?.discoveries, [
      { kind: "correction", title: "Wrong ticket", body: "This is already built." },
    ]);
    assert.equal(variant(result, "finished")?.discoveriesDropped, 2);
  });

  it("drops and counts a subdirectory under the discoveries mount, rather than passing over it silently", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      await writeDiscovery(
        discoveriesDirectory,
        { kind: "correction", title: "Wrong ticket", body: "This is already built." },
        "1.json",
      );
      await mkdir(path.join(discoveriesDirectory, "2"));
      return { output: "implemented the thing", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.deepEqual(variant(result, "finished")?.discoveries, [
      { kind: "correction", title: "Wrong ticket", body: "This is already built." },
    ]);
    assert.equal(variant(result, "finished")?.discoveriesDropped, 1);
  });

  it("carries discoveries filed by a run that gave up", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      await writeDiscovery(
        discoveriesDirectory,
        { kind: "prerequisite", title: "Needs a migration first", body: "The column does not exist yet." },
        "1.json",
      );
      return { output: "could not proceed", tokensUsed: tokenCount(0), failure: "no permission" };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "gave-up");
    assert.deepEqual(variant(result, "gave-up")?.discoveries, [
      { kind: "prerequisite", title: "Needs a migration first", body: "The column does not exist yet." },
    ]);
  });

  it("carries discoveries filed by a run that was cut off", async () => {
    const directory = await project();
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      await writeDiscovery(
        discoveriesDirectory,
        { kind: "correction", title: "Wrong repo", body: "This belongs in the other service." },
        "1.json",
      );
      return { output: LIMIT_REFUSAL, tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(result.kind, "limit-refused");
    assert.deepEqual(variant(result, "limit-refused")?.discoveries, [
      { kind: "correction", title: "Wrong repo", body: "This belongs in the other service." },
    ]);
  });

  it("gives two runs in progress at once separate discoveries directories, neither seeing the other's", async () => {
    const directory = await project();
    const held = heldAgents(2, async ({ discoveriesDirectory }) => {
      await writeDiscovery(
        discoveriesDirectory,
        { kind: "suggestion", title: `Filed by ${discoveriesDirectory}`, body: "Only mine." },
        "1.json",
      );
      return { output: "", tokensUsed: tokenCount(0) };
    });
    const sandbox = testSandbox(held.container);

    const first = sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
    const second = sandbox.run({ image: TEST_IMAGE,
      ticket: { ...TICKET, number: issueNumber(8) },
      checkout: directory,
      spendCeiling: CEILING,
    });
    await held.allInProgress;
    held.release();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    const firstTitle = variant(firstResult, "finished")?.discoveries?.[0]?.title;
    const secondTitle = variant(secondResult, "finished")?.discoveries?.[0]?.title;
    assert.notEqual(firstTitle, undefined);
    assert.notEqual(secondTitle, undefined);
    assert.notEqual(firstTitle, secondTitle);
  });

  it("still gives a reviewer, mounted read-only, a writable discoveries location", async () => {
    const directory = await project();
    let mount: Mount | undefined;
    const sandbox = testSandbox(async (options) => {
      mount = options.mount;
      // Written, not merely asserted absolute: a reviewer's read-only clone
      // mount must not have also made this one read-only.
      await writeDiscovery(
        options.discoveriesDirectory,
        { kind: "clarification", title: "Read narrowly", body: "Only the touched module." },
        "1.json",
      );
      return { output: "posted", tokensUsed: tokenCount(0) };
    });

    const result = await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(mount, "ro");
    assert.equal(variant(result, "finished")?.discoveries?.length, 1);
  });

  it("removes the discoveries directory once the run has ended", async () => {
    const directory = await project();
    let seen = "";
    const sandbox = testSandbox(async ({ discoveriesDirectory }) => {
      seen = discoveriesDirectory;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });

    assert.equal(await exists(seen), false);
  });
});

describe("containerSandbox.review", () => {
  const checkoutStates = {
    "detached at a commit off the default branch": async (directory: Checkout) => {
      await run("git", ["-C", directory, "switch", "--quiet", "--create", "parked"]);
      await commitFile(directory, "parked.md", "Parked");
      await run("git", ["-C", directory, "checkout", "--quiet", "--detach"]);
    },
    "parked on another branch": async (directory: Checkout) => {
      await run("git", ["-C", directory, "switch", "--quiet", "--create", "parked"]);
    },
  };

  for (const [state, setUp] of Object.entries(checkoutStates)) {
    it(`takes its base from the remote's default branch when the checkout is ${state}`, async () => {
      const directory = await project();
      await setUp(directory);
      let seenBase: string | undefined;
      const sandbox = testSandbox(async ({ base }) => {
        seenBase = base;
        return { output: "", tokensUsed: tokenCount(0) };
      });

      await sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING });

      assert.equal(seenBase, "main");
    });
  }

  it("fails at its start when the checkout has no origin/HEAD", async () => {
    const directory = await project();
    // Git 2.48+ re-creates a missing origin/HEAD on fetch unless told not to.
    await run("git", ["-C", directory, "config", "remote.origin.followRemoteHEAD", "never"]);
    await run("git", ["-C", directory, "remote", "set-head", "origin", "--delete"]);
    const sandbox = testSandbox(undefined);

    await assert.rejects(sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING }), /no origin\/HEAD/);
  });

  it("mounts a clone of its own, read-only", async () => {
    const directory = await project();
    const mounts: (Mount | undefined)[] = [];
    const seen: string[] = [];
    const sandbox = testSandbox(async ({ directory: mounted, mount }) => {
      seen.push(mounted);
      mounts.push(mount);
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(seen.length, 1);
    assert.notEqual(seen[0], directory);
    assert.deepEqual(mounts, ["ro"]);
  });

  it("calls onStarted with the run's own transcript directory too", async () => {
    const directory = await project();
    let seenInContainer = "";
    const sandbox = testSandbox(async ({ transcriptDirectory: seen }) => {
      seenInContainer = seen;
      return { output: "", tokensUsed: tokenCount(0) };
    });
    let seenByCaller: string | undefined;

    await sandbox.review(
      { image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING },
      (started) => {
        seenByCaller = started.transcriptDirectory;
      },
    );

    assert.equal(seenByCaller, seenInContainer);
  });

  it("passes the review's model to the agent CLI the same way a run does, and stays read-only", async () => {
    const directory = await project();
    let seenModel: string | undefined;
    let seenMount: Mount | undefined;
    const sandbox = testSandbox(async ({ model, mount }) => {
      seenModel = model;
      seenMount = mount;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("opus"),
    });

    assert.equal(seenModel, "opus");
    assert.equal(seenMount, "ro");
  });

  it("names the pull request to review, since the clone's origin can't say", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(
      asked,
      new RegExp(REVIEW_TICKET.pullRequest.url.replace(/\//g, "\\/")),
    );
    assert.match(asked, /mattpocock-skills:code-review/);
  });

  it("tells the reviewer to wait for every sub-agent it started before posting or answering", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(
      asked,
      /Wait for every\s+sub-agent you started to report back before you post/,
    );
  });

  it("names both standards files as the documented standards the review checks against", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /docs\/agents\/coding-standards\.md/);
    assert.match(asked, /docs\/project-standards\.md/);
  });

  it("tells the agent the four discovery kinds, the path and shape to file one, and the one-suggestion limit", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assertDiscoveryInstructions(asked);
  });

  it("asks the reviewer to read the pull request body's Nits section and post each worth doing as a finding", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(
      asked,
      new RegExp(
        `Read the pull request body's \`${NIT_SECTION_HEADING}\` section.*post each nit\\s+worth doing as a review finding`,
      ),
    );
  });

  /**
   * The skill's own last step only aggregates the two reports — posting is
   * the prompt's to spell out, and a finding dropped as one summary comment
   * loses the very context (the line it is about) that makes it useful.
   */
  it("asks for each finding posted inline, not as one aggregated comment", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /pulls\/<number>\/reviews/);
    assert.match(asked, /"comments":\s*\[\{"path"/);
    assert.doesNotMatch(asked, /gh pr comment/);
  });

  /**
   * The prompt has no wording of a finding's shape of its own: it shows the
   * reviewer exactly {@link reviewFindingTemplate}'s output, the same
   * rendering `RepoHost.hasReviewFindings` checks a posted finding against.
   */
  it("shows the reviewer the finding shape the repo host checks for, not a wording of its own", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.ok(asked.includes(reviewFindingTemplate()));
  });

  /**
   * A `--print` run has nobody on the other end. A reviewer that finishes,
   * then asks "shall I submit this?", posts nothing — and the loop hands the
   * ticket back with the findings surviving only in its comment.
   */
  it("says the run is unattended, so the review is submitted without asking", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /unattended/);
    assert.match(asked, /without asking/);
  });

  /**
   * The reviewer posts with the developer's own `GH_TOKEN`, so an
   * apply-review workflow watching for that comment cannot tell the
   * reviewer's from the developer's by author. Acting on the review is the
   * developer's call, not the reviewer's — and no other line of the prompt
   * may say otherwise, so `/apply-review` appears in it exactly once.
   */
  it("forbids the reviewer from ever posting /apply-review", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /developer's own GitHub credential, so nothing marks a comment of yours\s+apart from one the developer wrote\./);
    assert.match(asked, /Never post a comment whose whole body is\s+`\/apply-review`\s+— acting on this review is the developer's call, not yours\./);
    assert.equal(asked.match(/\/apply-review/g)?.length, 1);
  });

  /**
   * A reviewer has nothing to commit, and nothing here ever fetches a branch
   * back — unlike a run, whose whole product is the branch it leaves.
   */
  it("creates no branch and leaves the checkout untouched, whatever the agent does", async () => {
    const directory = await project();
    const before = await headOf(directory);
    const sandbox = testSandbox(async () => ({
      output: "",
      tokensUsed: tokenCount(0),
    }));

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.deepEqual(await branchesIn(directory), ["main"]);
    assert.equal(await headOf(directory), before);
  });

  it("returns the agent's own output and what the review cost", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: "posted findings",
      tokensUsed: tokenCount(9_000),
    }));

    const result = await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(result.kind, "finished");
    assert.equal(variant(result, "finished")?.output, "posted findings");
    assert.equal(result.tokensUsed, tokenCount(9_000));
  });

  it("reports a failed agent rather than throwing", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => {
      throw new Error("the agent gave up");
    });

    const result = await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(result.kind, "gave-up");
    assert.match(variant(result, "gave-up")?.reason ?? "", /gave up/);
    assert.match(variant(result, "gave-up")?.output ?? "", /gave up/);
  });

  it("reports a limit refusal apart from a failed reviewer", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: LIMIT_REFUSAL,
      tokensUsed: tokenCount(0),
      failure: "Command failed: docker run",
    }));

    const result = await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(result.kind, "limit-refused");
    assert.equal(variant(result, "limit-refused")?.words, LIMIT_REFUSAL);
  });

  it("reports a provider failure apart from a failed reviewer", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => PROVIDER_FAILED_RUN);

    const result = await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(result.kind, "provider-failed");
    assert.equal(
      variant(result, "provider-failed")?.words,
      PROVIDER_FAILURE_JSON_RESULT,
    );
  });

  it("reports a model refusal apart from a reviewer that gave up, naming the model and the CLI's words", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: MODEL_REFUSAL_WORDS,
      tokensUsed: tokenCount(0),
      failure: "Command failed: docker run",
      modelRefused: MODEL_REFUSAL_WORDS,
    }));

    const result = await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("this-model-does-not-exist-xyz"),
    });

    assert.equal(result.kind, "model-refused");
    assert.deepEqual(variant(result, "model-refused")?.refusal, {
      model: modelName("this-model-does-not-exist-xyz"),
      words: MODEL_REFUSAL_WORDS,
    });
  });

  it("takes the clone away once the review finishes", async () => {
    const directory = await project();
    let clone = "";
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      clone = mounted;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.review({ image: TEST_IMAGE,
      ticket: REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(await exists(clone), false);
  });

  /**
   * `GH_REVIEW_TOKEN` is what stands between a reviewer and the developer's
   * own push-capable credential — see `Mount` and `envFor` in
   * container-sandbox.ts. Absent, a reviewer must not silently fall back to
   * the implementation's token: that would leave the AC this closes ("cannot
   * push, prevented rather than merely discouraged") unenforced again.
   */
  it("refuses to start a reviewer with no separately scoped credential", async (t) => {
    const directory = await project();
    const oauth = process.env["CLAUDE_CODE_OAUTH_TOKEN"];
    const reviewToken = process.env["GH_REVIEW_TOKEN"];
    process.env["CLAUDE_CODE_OAUTH_TOKEN"] = "test-oauth-token";
    delete process.env["GH_REVIEW_TOKEN"];
    t.after(() => {
      if (oauth === undefined) {
        delete process.env["CLAUDE_CODE_OAUTH_TOKEN"];
      } else {
        process.env["CLAUDE_CODE_OAUTH_TOKEN"] = oauth;
      }
      if (reviewToken !== undefined) {
        process.env["GH_REVIEW_TOKEN"] = reviewToken;
      }
    });

    // The real container, which asks before it ever reaches docker — so this
    // needs no docker to run, and would pass the same with it.
    await assert.rejects(
      testSandbox().review({ image: TEST_IMAGE,
        ticket: REVIEW_TICKET,
        checkout: directory,
        spendCeiling: CEILING,
      }),
      (error: Error) =>
        error instanceof AgentNeverRan &&
        /GH_REVIEW_TOKEN/.test(error.message),
    );
  });

  it("reviews side by side with an implementation run on the same checkout", HANGS, async () => {
    const directory = await project();
    const held = heldAgents(2, async () => ({
      output: "",
      tokensUsed: tokenCount(0),
    }));
    const sandbox = testSandbox(held.container);

    const both = Promise.all([
      sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      sandbox.review({ image: TEST_IMAGE,
        ticket: REVIEW_TICKET,
        checkout: directory,
        spendCeiling: CEILING,
      }),
    ]);
    // Never settles if the review waits for the run to finish.
    await held.allInProgress;
    held.release();
    await both;
  });
});

describe("containerSandbox.specReview", () => {
  it("mounts a clone of its own, read-only", async () => {
    const directory = await project();
    const mounts: (Mount | undefined)[] = [];
    const seen: string[] = [];
    const sandbox = testSandbox(async ({ directory: mounted, mount }) => {
      seen.push(mounted);
      mounts.push(mount);
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(seen.length, 1);
    assert.notEqual(seen[0], directory);
    assert.deepEqual(mounts, ["ro"]);
  });

  it("passes the spec review's model to the agent CLI the same way a run does, and stays read-only", async () => {
    const directory = await project();
    let seenModel: string | undefined;
    let seenMount: Mount | undefined;
    const sandbox = testSandbox(async ({ model, mount }) => {
      seenModel = model;
      seenMount = mount;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("opus"),
    });

    assert.equal(seenModel, "opus");
    assert.equal(seenMount, "ro");
  });

  it("names the ticket and asks for the supertask it is a sub-issue of, since the clone's origin can't say", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, new RegExp(`#${SPEC_REVIEW_TICKET.number}\\b`));
    assert.match(asked, /--json parent/);
    assert.match(asked, /supertask/);
  });

  it("tells the agent the four discovery kinds, the path and shape to file one, and the one-suggestion limit", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assertDiscoveryInstructions(asked);
  });

  it("tells the agent to report and stop where the ticket has no parent to review against", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /no parent/);
    assert.match(asked, /report that/);
  });

  it("asks for the repo reviewed against the supertask's body, and forbids committing or pushing", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /gaps between its sub-issues, drift from the/);
    assert.match(asked, /do not commit or push anything/);
  });

  it("says filing a discovery is the one way the run opens or comments on anything, never that it must not open issues", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /filing a discovery below is the/);
    assert.match(asked, /one way this run opens or comments on anything else/);
    assert.doesNotMatch(asked, /do not open issues/);
    assert.doesNotMatch(asked, /never open issues/);
  });

  it("asks for a required announcement of the whole supertask in its structured answer", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /`announcement` field of your structured answer/);
    assert.match(asked, /whole supertask/);
    assert.doesNotMatch(asked, /optional `announcement`/);
  });

  it("carries the announcement the agent gave on the finished outcome", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: "no drift found",
      tokensUsed: tokenCount(1),
      announcement: announcement("The board now shows what landed."),
    }));

    const outcome = await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(variant(outcome, "finished")?.announcement, "The board now shows what landed.");
  });

  it("drops an announcement a ux or design review gave, which are not asked for one", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: "done",
      tokensUsed: tokenCount(1),
      announcement: announcement("The board now shows what landed."),
    }));

    const ux = await sandbox.uxReview({ image: TEST_IMAGE,
      ticket: UX_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });
    const design = await sandbox.designReview({
      image: TEST_IMAGE,
      ticket: DESIGN_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(variant(ux, "finished")?.announcement, undefined);
    assert.equal(variant(design, "finished")?.announcement, undefined);
  });

  it("says the run is unattended, so it reports without asking", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.match(asked, /unattended/);
    assert.match(asked, /without asking/);
  });

  it("creates no branch and leaves the checkout untouched, whatever the agent does", async () => {
    const directory = await project();
    const before = await headOf(directory);
    const sandbox = testSandbox(async () => ({
      output: "",
      tokensUsed: tokenCount(0),
    }));

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.deepEqual(await branchesIn(directory), ["main"]);
    assert.equal(await headOf(directory), before);
  });

  it("returns the agent's own findings as the outcome's output, and what the run cost", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => ({
      output: "no drift found",
      tokensUsed: tokenCount(9_000),
    }));

    const result: SpecReviewOutcome = await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(result.kind, "finished");
    assert.equal(variant(result, "finished")?.output, "no drift found");
    assert.equal(result.tokensUsed, tokenCount(9_000));
  });

  it("reports a failed agent rather than throwing", async () => {
    const directory = await project();
    const sandbox = testSandbox(async () => {
      throw new Error("the agent gave up");
    });

    const result = await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(result.kind, "gave-up");
    assert.match(variant(result, "gave-up")?.reason ?? "", /gave up/);
  });

  /**
   * `GH_REVIEW_TOKEN` is what stands between a spec reviewer and the
   * developer's own push-capable credential, exactly as it does for a
   * review — see `Mount` and `envFor` in container-sandbox.ts.
   */
  it("refuses to start a spec reviewer with no separately scoped credential", async (t) => {
    const directory = await project();
    const oauth = process.env["CLAUDE_CODE_OAUTH_TOKEN"];
    const reviewToken = process.env["GH_REVIEW_TOKEN"];
    process.env["CLAUDE_CODE_OAUTH_TOKEN"] = "test-oauth-token";
    delete process.env["GH_REVIEW_TOKEN"];
    t.after(() => {
      if (oauth === undefined) {
        delete process.env["CLAUDE_CODE_OAUTH_TOKEN"];
      } else {
        process.env["CLAUDE_CODE_OAUTH_TOKEN"] = oauth;
      }
      if (reviewToken !== undefined) {
        process.env["GH_REVIEW_TOKEN"] = reviewToken;
      }
    });

    await assert.rejects(
      testSandbox().specReview({ image: TEST_IMAGE,
        ticket: SPEC_REVIEW_TICKET,
        checkout: directory,
        spendCeiling: CEILING,
      }),
      (error: Error) =>
        error instanceof AgentNeverRan &&
        /GH_REVIEW_TOKEN/.test(error.message),
    );
  });

  it("takes the clone away once the run finishes", async () => {
    const directory = await project();
    let clone = "";
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      clone = mounted;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(await exists(clone), false);
  });
});

const APPLY_REVIEW_TICKET: ApplyReviewTicket = {
  repo: repoSlug("nadav-alon/pilot"),
  number: issueNumber(43),
  title: "Apply the review on the draft pull request for #7",
  pullRequest: {
    kind: "apply-review",
    url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
  },
};

/**
 * A project checkout whose `origin` is a bare repository standing in for
 * GitHub, holding the pull request's head branch one commit ahead of what the
 * checkout has — so a clone on the right branch can only have come from the
 * repo host, never from the checkout.
 */
async function hostedProject(): Promise<{
  directory: Checkout;
  hosted: string;
  headCommit: string;
}> {
  const directory = await project();
  const { stdout } = await run("git", ["-C", directory, "remote", "get-url", "origin"]);
  const hosted = stdout.trim();

  const elsewhere = await mkdtemp(path.join(tmpdir(), "sandbox-elsewhere-"));
  await run("git", ["clone", "--quiet", hosted, elsewhere]);
  await identify(elsewhere);
  await run("git", ["-C", elsewhere, "switch", "--create", BRANCH]);
  await writeFile(path.join(elsewhere, "work.md"), "work\n");
  await run("git", ["-C", elsewhere, "add", "."]);
  await run("git", ["-C", elsewhere, "commit", "--message", "Work"]);
  await run("git", ["-C", elsewhere, "push", "--quiet", "origin", BRANCH]);

  return { directory, hosted, headCommit: await headOf(elsewhere) };
}

/** The head lookup a hosted project's pull request answers with. */
const headIsBranch = async () => branch(BRANCH);

/**
 * Redirects git's fetches of `from` to `to` for the length of the test, by
 * pointing `GIT_CONFIG_GLOBAL` at a config carrying nothing but that one
 * `insteadOf` — so a test can prove a URL was rewritten to `from` by making
 * the real fetch that follows only succeed when it was.
 */
async function withInsteadOf(
  t: TestContext,
  from: string | readonly string[],
  to: string,
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "git-config-"));
  const config = path.join(dir, "gitconfig");
  const rewritten = [from].flat().map((address) => `\tinsteadOf = ${address}\n`);
  await writeFile(config, `[url "${to}"]\n${rewritten.join("")}`);
  const previous = process.env["GIT_CONFIG_GLOBAL"];
  process.env["GIT_CONFIG_GLOBAL"] = config;
  t.after(() => {
    if (previous === undefined) {
      delete process.env["GIT_CONFIG_GLOBAL"];
    } else {
      process.env["GIT_CONFIG_GLOBAL"] = previous;
    }
  });
}

const MOVED_HEAD = "0123456789abcdef0123456789abcdef01234567";

/** The `branchMoved` an agent run carries for `said`, which must not be blank. */
function branchMovedSaying(said: string): Pick<AgentRun, "branchMoved"> {
  const branchMoved = branchMovedFrom(said);
  if (branchMoved === undefined) {
    throw new Error("branchMovedSaying needs a non-blank answer");
  }
  return { branchMoved };
}

/** Asks `sandbox` to apply the review on `APPLY_REVIEW_TICKET`, against `directory`. */
function applyReviewOn(sandbox: Sandbox, directory: Checkout, image: ImageTag = TEST_IMAGE) {
  return sandbox.applyReview({
    ticket: APPLY_REVIEW_TICKET,
    checkout: directory,
    spendCeiling: CEILING,
    image,
  });
}

describe("containerSandbox.uxReview", () => {
  it("mounts a clone of its own writable, credentialled as a review, with a browser", async () => {
    const directory = await project();
    const seen: string[] = [];
    const options: {
      mount?: Mount;
      credential?: Credential;
      playwrightMcp?: true;
    }[] = [];
    const sandbox = testSandbox(async ({ directory: mounted, mount, credential, playwrightMcp }) => {
      seen.push(mounted);
      options.push({ mount, credential, ...(playwrightMcp && { playwrightMcp }) });
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.uxReview({ image: TEST_IMAGE,
      ticket: UX_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(seen.length, 1);
    assert.notEqual(seen[0], directory);
    assert.deepEqual(options, [{ mount: "rw", credential: "review", playwrightMcp: true }]);
  });

  it("asks for no browser, and a developer credential only where a run needs one, for every other kind", async () => {
    const directory = await project();
    const seen: { credential: Credential; playwrightMcp?: true }[] = [];
    const sandbox = testSandbox(async ({ credential, playwrightMcp }) => {
      seen.push({ credential, ...(playwrightMcp && { playwrightMcp }) });
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
    await sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING });
    await sandbox.specReview({ image: TEST_IMAGE,
      ticket: SPEC_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.deepEqual(seen, [
      { credential: "developer" },
      { credential: "review" },
      { credential: "review" },
    ]);
  });

  it("passes the ux review's model to the agent CLI the same way a run does", async () => {
    const directory = await project();
    let seenModel: string | undefined;
    const sandbox = testSandbox(async ({ model }) => {
      seenModel = model;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.uxReview({ image: TEST_IMAGE,
      ticket: UX_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("fable"),
    });

    assert.equal(seenModel, "fable");
  });

  it("invokes the ux-review skill on the ticket, forbids committing, and gives the discovery instructions", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.uxReview({ image: TEST_IMAGE,
      ticket: UX_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.ok(
      asked.startsWith(
        `/ux-review https://github.com/nadav-alon/pilot/issues/${UX_REVIEW_TICKET.number}`,
      ),
    );
    assert.match(asked, /do not commit or push/);
    assert.match(asked, /unattended/);
    assertDiscoveryInstructions(asked);
  });

  it("hands the agent's own output back as the outcome, and leaves the checkout and its branches as they were", async () => {
    const directory = await project();
    const before = (await run("git", ["-C", directory, "branch", "--list"])).stdout;
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      await identify(mounted);
      await writeFile(path.join(mounted, "scratch.txt"), "built here\n");
      await run("git", ["-C", mounted, "add", "."]);
      await run("git", ["-C", mounted, "commit", "--quiet", "-m", "scratch"]);
      return { output: "The layout jumps on load.", tokensUsed: tokenCount(3) };
    });

    const result = await sandbox.uxReview({ image: TEST_IMAGE,
      ticket: UX_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(result.kind, "finished");
    assert.equal(variant(result, "finished")?.output, "The layout jumps on load.");
    assert.equal(
      (await run("git", ["-C", directory, "branch", "--list"])).stdout,
      before,
    );
    assert.equal(await exists(path.join(directory, "scratch.txt")), false);
  });

  it("takes the clone away once the run finishes", async () => {
    const directory = await project();
    let clone = "";
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      clone = mounted;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.uxReview({ image: TEST_IMAGE,
      ticket: UX_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(await exists(clone), false);
  });

  it("refuses to start with no separately scoped credential, though its clone is writable", async (t) => {
    const directory = await project();
    const oauth = process.env["CLAUDE_CODE_OAUTH_TOKEN"];
    const reviewToken = process.env["GH_REVIEW_TOKEN"];
    process.env["CLAUDE_CODE_OAUTH_TOKEN"] = "test-oauth-token";
    delete process.env["GH_REVIEW_TOKEN"];
    t.after(() => {
      if (oauth === undefined) {
        delete process.env["CLAUDE_CODE_OAUTH_TOKEN"];
      } else {
        process.env["CLAUDE_CODE_OAUTH_TOKEN"] = oauth;
      }
      if (reviewToken !== undefined) {
        process.env["GH_REVIEW_TOKEN"] = reviewToken;
      }
    });

    await assert.rejects(
      testSandbox().uxReview({ image: TEST_IMAGE,
        ticket: UX_REVIEW_TICKET,
        checkout: directory,
        spendCeiling: CEILING,
      }),
      (error: Error) =>
        error instanceof AgentNeverRan && /GH_REVIEW_TOKEN/.test(error.message),
    );
  });
});

describe("containerSandbox.designReview", () => {
  it("mounts a clone of its own writable, credentialled as a review, with a browser", async () => {
    const directory = await project();
    const seen: string[] = [];
    const options: { mount?: Mount; credential?: Credential; playwrightMcp?: true }[] = [];
    const sandbox = testSandbox(async ({ directory: mounted, mount, credential, playwrightMcp }) => {
      seen.push(mounted);
      options.push({ mount, credential, ...(playwrightMcp && { playwrightMcp }) });
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.designReview({
      image: TEST_IMAGE,
      ticket: DESIGN_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.equal(seen.length, 1);
    assert.notEqual(seen[0], directory);
    assert.deepEqual(options, [{ mount: "rw", credential: "review", playwrightMcp: true }]);
  });

  it("invokes the design-review skill on the ticket, forbids committing, and gives the discovery instructions", async () => {
    const directory = await project();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    });

    await sandbox.designReview({
      image: TEST_IMAGE,
      ticket: DESIGN_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    assert.ok(
      asked.startsWith(
        `/design-review https://github.com/nadav-alon/pilot/issues/${DESIGN_REVIEW_TICKET.number}`,
      ),
    );
    assert.match(asked, /do not commit or push/);
    assert.match(asked, /unattended/);
    assertDiscoveryInstructions(asked);
  });

  it("passes the model along and hands the agent's own output back, leaving the checkout as it was", async () => {
    const directory = await project();
    const before = (await run("git", ["-C", directory, "branch", "--list"])).stdout;
    let seenModel: string | undefined;
    const sandbox = testSandbox(async ({ directory: mounted, model }) => {
      seenModel = model;
      await writeFile(path.join(mounted, "scratch.txt"), "built here\n");
      return { output: "The type scale skips a role.", tokensUsed: tokenCount(3) };
    });

    const result = await sandbox.designReview({
      image: TEST_IMAGE,
      ticket: DESIGN_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("fable"),
    });

    assert.equal(seenModel, "fable");
    assert.equal(result.kind, "finished");
    assert.equal(variant(result, "finished")?.output, "The type scale skips a role.");
    assert.equal((await run("git", ["-C", directory, "branch", "--list"])).stdout, before);
    assert.equal(await exists(path.join(directory, "scratch.txt")), false);
  });

});

describe("containerSandbox.applyReview", () => {
  const checkoutStates = {
    "detached at a commit off the default branch": async (directory: Checkout) => {
      await run("git", ["-C", directory, "switch", "--quiet", "--create", "parked"]);
      await commitFile(directory, "parked.md", "Parked");
      await run("git", ["-C", directory, "checkout", "--quiet", "--detach"]);
    },
    "parked on another branch": async (directory: Checkout) => {
      await run("git", ["-C", directory, "switch", "--quiet", "--create", "parked"]);
    },
  };

  const start = (kind: "rebase" | "apply-review", sandbox: Sandbox, directory: Checkout) =>
    kind === "rebase" ? rebaseOn(sandbox, directory) : applyReviewOn(sandbox, directory);

  for (const kind of ["rebase", "apply-review"] as const) {
    for (const [state, setUp] of Object.entries(checkoutStates)) {
      it(`a ${kind} run takes its base from the remote's default branch when the checkout is ${state}`, async () => {
        const { directory } = await hostedProject();
        await setUp(directory);
        let seenBase: string | undefined;
        const sandbox = testSandbox(async ({ base }) => {
          seenBase = base;
          return { output: "", tokensUsed: tokenCount(0) };
        }, headIsBranch);

        await start(kind, sandbox, directory);

        assert.equal(seenBase, "main");
      });
    }

    it(`a ${kind} run fails at its start when the checkout has no origin/HEAD`, async () => {
      const { directory } = await hostedProject();
      // Git 2.48+ re-creates a missing origin/HEAD on fetch unless told not to.
      await run("git", ["-C", directory, "config", "remote.origin.followRemoteHEAD", "never"]);
      await run("git", ["-C", directory, "remote", "set-head", "origin", "--delete"]);
      const sandbox = testSandbox(undefined, headIsBranch);

      await assert.rejects(start(kind, sandbox, directory), /no origin\/HEAD/);
    });
  }

  it("mounts a clone of its own, read-write, on the pull request's head branch as the repo host has it", async () => {
    const { directory, headCommit } = await hostedProject();
    const seen: { mounted: string; mount: Mount; on: string; at: string }[] = [];
    const sandbox = testSandbox(async ({ directory: mounted, mount }) => {
      seen.push({
        mounted,
        mount,
        on: (await run("git", ["-C", mounted, "branch", "--show-current"])).stdout.trim(),
        at: await headOf(mounted),
      });
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);

    assert.equal(seen.length, 1);
    assert.notEqual(seen[0]?.mounted, directory);
    assert.equal(seen[0]?.mount, "rw");
    assert.equal(seen[0]?.on, BRANCH);
    assert.equal(seen[0]?.at, headCommit);
  });

  it("hands the container the project's declared mounts", async () => {
    const { directory } = await hostedProject();
    const mounts = [
      { host: hostPath("/srv/pilot/config"), container: containerPath("/mnt/config") },
    ];
    let seen: unknown;
    const sandbox = testSandbox(async (options) => {
      seen = options.mounts;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await sandbox.applyReview({
      image: TEST_IMAGE,
      ticket: APPLY_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      mounts,
    });

    assert.deepEqual(seen, mounts);
  });

  it("calls onStarted with the run's own transcript directory too", async () => {
    const { directory } = await hostedProject();
    let seenInContainer = "";
    const sandbox = testSandbox(async ({ transcriptDirectory: seen }) => {
      seenInContainer = seen;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);
    let seenByCaller: string | undefined;

    await sandbox.applyReview(
      { image: TEST_IMAGE, ticket: APPLY_REVIEW_TICKET, checkout: directory, spendCeiling: CEILING },
      (started) => {
        seenByCaller = started.transcriptDirectory;
      },
    );

    assert.equal(seenByCaller, seenInContainer);
  });

  /**
   * The container holds a token, not an SSH key, so an SSH origin has to
   * become its HTTPS address before the clone can push through it — see
   * `pushableRemote` in container-sandbox.ts. Proven by redirecting that
   * exact HTTPS address to the bare repo standing in for the repo host: the
   * fetch it drives only lands on the right commit if the rewrite was right.
   */
  for (const ssh of [
    "git@github.com:nadav-alon/pilot.git",
    "git@github.com:nadav-alon/pilot",
    "ssh://git@github.com/nadav-alon/pilot.git",
  ]) {
    it(`reaches ${ssh} over HTTPS, which the container's token can push to`, async (t) => {
      const { directory, hosted, headCommit } = await hostedProject();
      await run("git", ["-C", directory, "remote", "set-url", "origin", ssh]);
      // The checkout's own fetch uses the address as written; the clone's uses its HTTPS form.
      await withInsteadOf(t, ["https://github.com/nadav-alon/pilot.git", ssh], hosted);
      const sandbox = testSandbox(
        async ({ directory: mounted }) => ({
          output: await headOf(mounted),
          tokensUsed: tokenCount(0),
        }),
        headIsBranch,
      );

      const result = await applyReviewOn(sandbox, directory);

      assert.equal(variant(result, "finished")?.output, headCommit);
    });
  }

  it("looks the head branch up from the ticket's own pull request", async () => {
    const { directory } = await hostedProject();
    const asked: string[] = [];
    const sandbox = testSandbox(
      async () => ({ output: "", tokensUsed: tokenCount(0) }),
      async (pullRequest) => {
        asked.push(pullRequest);
        return branch(BRANCH);
      },
    );

    await applyReviewOn(sandbox, directory);

    assert.deepEqual(asked, [APPLY_REVIEW_TICKET.pullRequest.url]);
  });

  /**
   * The agent pushes from inside the container, where the checkout's path
   * means nothing: the clone's own remote has to be the repo host, with the branch
   * tracking it, or a plain `git push` goes nowhere.
   */
  it("leaves the branch tracking the repo host, so the agent's plain push lands on the pull request", async () => {
    const { directory, hosted } = await hostedProject();
    let pushed = "";
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      await identify(mounted);
      await writeFile(path.join(mounted, "applied.md"), "applied\n");
      await run("git", ["-C", mounted, "add", "."]);
      await run("git", ["-C", mounted, "commit", "--message", "Apply"]);
      await run("git", ["-C", mounted, "push", "--quiet"]);
      pushed = await headOf(mounted);
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);

    assert.equal(await headOf(hosted, BRANCH), pushed);
  });

  it("fetches no branch back and creates none in the checkout, whatever the agent does", async () => {
    const { directory } = await hostedProject();
    const before = await headOf(directory);
    const sandbox = testSandbox(agentCommitting(["applied.md"]), headIsBranch);

    await applyReviewOn(sandbox, directory);

    assert.deepEqual(await branchesIn(directory), ["main"]);
    assert.equal(await headOf(directory), before);
  });

  it("names the pull request and invokes the apply-pr-review skill on it", async () => {
    const { directory } = await hostedProject();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);

    assert.ok(
      asked.includes(`/apply-pr-review ${APPLY_REVIEW_TICKET.pullRequest.url}`),
      asked,
    );
    assert.match(asked, /unattended/);
  });

  it("asks an apply-review run to leave the branch green, and allows one re-run of a failed job when no defect is found", async () => {
    const { directory } = await hostedProject();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);

    assert.match(asked, /run the repo's typecheck and its tests and leave the branch green/);
    assert.match(asked, /any further check its agent instructions name/);
    assert.match(asked, /re-running the failed job once instead of changing code/);
    assert.match(asked, /if it\s+is still red, say so in your reply to that thread/);
  });

  it("asks the agent to push after each commit rather than once at the end", async () => {
    const { directory } = await hostedProject();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);

    assert.match(asked, /Push after each commit rather than once at the end/);
  });

  it("tells the agent the four discovery kinds, the path and shape to file one, and the one-suggestion limit", async () => {
    const { directory } = await hostedProject();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);

    assertDiscoveryInstructions(asked);
  });

  it("passes the model to the agent CLI", async () => {
    const { directory } = await hostedProject();
    let seen: string | undefined;
    const sandbox = testSandbox(async ({ model }) => {
      seen = model;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await sandbox.applyReview({ image: TEST_IMAGE,
      ticket: APPLY_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("sonnet"),
    });

    assert.equal(seen, "sonnet");
  });

  it("passes the effort to the agent CLI", async () => {
    const { directory } = await hostedProject();
    let seen: string | undefined;
    const sandbox = testSandbox(async ({ effort }) => {
      seen = effort;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await sandbox.applyReview({
      image: TEST_IMAGE,
      ticket: APPLY_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      effort: effortLevel("high"),
    });

    assert.equal(seen, "high");
  });

  it("returns the agent's own output and what the run cost", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => ({
      output: "answered 3 threads",
      tokensUsed: tokenCount(9_000),
    }), headIsBranch);

    const result = await applyReviewOn(sandbox, directory);

    assert.deepEqual(result, {
      kind: "finished",
      output: "answered 3 threads",
      tokensUsed: tokenCount(9_000),
      discoveries: [],
      discoveriesDropped: 0,
    });
  });

  it("reports a failed agent rather than throwing", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => {
      throw new Error("the agent gave up");
    }, headIsBranch);

    const result = await applyReviewOn(sandbox, directory);

    assert.equal(result.kind, "gave-up");
    assert.match(variant(result, "gave-up")?.reason ?? "", /gave up/);
    assert.equal(variant(result, "gave-up")?.movedHead, undefined);
  });

  it("reports a push rejected because the branch moved as gave-up, carrying the moved head", async () => {
    const { directory } = await hostedProject();
    const report = "Push rejected: the branch moved under me.";
    const sandbox = testSandbox(async () => ({
      output: report,
      ...branchMovedSaying(MOVED_HEAD),
      tokensUsed: tokenCount(500),
    }), headIsBranch);

    const result = await applyReviewOn(sandbox, directory);

    assert.equal(result.kind, "gave-up");
    const gaveUp = variant(result, "gave-up");
    assert.equal(gaveUp?.movedHead, commitSha(MOVED_HEAD));
    assert.match(gaveUp?.reason ?? "", new RegExp(MOVED_HEAD));
    assert.equal(gaveUp?.output, report);
    assert.equal(result.tokensUsed, tokenCount(500));
  });

  it("gives up without a moved head when the agent named it by an abbreviated hash", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => ({
      output: "Push rejected.",
      ...branchMovedSaying("abc1234"),
      tokensUsed: tokenCount(0),
    }), headIsBranch);

    const result = await applyReviewOn(sandbox, directory);

    assert.equal(result.kind, "gave-up");
    assert.equal(variant(result, "gave-up")?.movedHead, undefined);
  });

  it("lands on the repo host's head even when the clone already has a branch of that name", async () => {
    const { directory, headCommit } = await hostedProject();
    // The checkout sits on a stale copy of the head branch, which the clone inherits.
    await run("git", ["-C", directory, "switch", "--quiet", "--create", BRANCH]);
    let at = "";
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      at = await headOf(mounted);
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);

    assert.equal(at, headCommit);
  });

  it("gives up without a moved head when the branchMoved field wraps the hash in other text", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => ({
      output: "Push rejected.",
      ...branchMovedSaying(`\`${MOVED_HEAD}\` (a note)`),
      tokensUsed: tokenCount(0),
    }), headIsBranch);

    const result = await applyReviewOn(sandbox, directory);

    assert.equal(result.kind, "gave-up");
    assert.equal(variant(result, "gave-up")?.movedHead, undefined);
  });

  it("reports a limit refusal as a review run does", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => ({
      output: LIMIT_REFUSAL,
      tokensUsed: tokenCount(0),
      failure: "Command failed: docker run",
    }), headIsBranch);

    const result = await applyReviewOn(sandbox, directory);

    assert.deepEqual(result, {
      kind: "limit-refused",
      words: LIMIT_REFUSAL,
      tokensUsed: tokenCount(0),
      discoveries: [],
      discoveriesDropped: 0,
    });
  });

  it("reports a provider failure as a review run does", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => PROVIDER_FAILED_RUN, headIsBranch);

    const result = await applyReviewOn(sandbox, directory);

    assert.deepEqual(result, {
      kind: "provider-failed",
      words: PROVIDER_FAILURE_JSON_RESULT,
      tokensUsed: tokenCount(0),
      discoveries: [],
      discoveriesDropped: 0,
    });
  });

  it("reports a model refusal as a review run does, naming the model and the CLI's words", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(
      async () => ({
        output: MODEL_REFUSAL_WORDS,
        tokensUsed: tokenCount(0),
        failure: "Command failed: docker run",
        modelRefused: MODEL_REFUSAL_WORDS,
      }),
      headIsBranch,
    );

    const result = await sandbox.applyReview({ image: TEST_IMAGE,
      ticket: APPLY_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("this-model-does-not-exist-xyz"),
    });

    assert.deepEqual(result, {
      kind: "model-refused",
      refusal: {
        model: modelName("this-model-does-not-exist-xyz"),
        words: MODEL_REFUSAL_WORDS,
      },
      tokensUsed: tokenCount(0),
      discoveries: [],
      discoveriesDropped: 0,
    });
  });

  it("rejects, starting no agent, when the head branch cannot be looked up", async () => {
    const { directory } = await hostedProject();
    let started = false;
    const sandbox = testSandbox(
      async () => {
        started = true;
        return { output: "", tokensUsed: tokenCount(0) };
      },
      async () => {
        throw new Error("gh: no pull request found");
      },
    );

    await assert.rejects(
      applyReviewOn(sandbox, directory),
      /no pull request found/,
    );
    assert.equal(started, false);
  });

  it("rejects, starting no agent, when the repo host has no such branch", async () => {
    const { directory } = await hostedProject();
    let started = false;
    const sandbox = testSandbox(
      async () => {
        started = true;
        return { output: "", tokensUsed: tokenCount(0) };
      },
      async () => branch("no-such-branch"),
    );

    await assert.rejects(
      applyReviewOn(sandbox, directory),
    );
    assert.equal(started, false);
  });

  it("rejects, starting no agent, when the checkout's origin is no address a clone can push to", async () => {
    const { directory, hosted } = await hostedProject();
    // A relative path the checkout can fetch from, but no clone can push to.
    await run("git", ["-C", directory, "remote", "set-url", "origin", path.relative(directory, hosted)]);
    let started = false;
    const sandbox = testSandbox(async () => {
      started = true;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await assert.rejects(
      applyReviewOn(sandbox, directory),
      /not an address a clone can push to/,
    );
    assert.equal(started, false);
  });

  it("rejects as an infrastructure failure when the agent never ran", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => {
      throw new AgentNeverRan("docker is not running");
    }, headIsBranch);

    await assert.rejects(
      applyReviewOn(sandbox, directory),
      AgentNeverRan,
    );
  });

  it("takes the clone away once the run ends", async () => {
    const { directory } = await hostedProject();
    let clone = "";
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      clone = mounted;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await applyReviewOn(sandbox, directory);

    assert.equal(await exists(clone), false);
  });

  describe("a push that touches a uniform file", () => {
    /** An agent that commits a change to `UNIFORM_FILES[0]` and pushes it, plain. */
    const touchesUniformFile: Container = async ({ directory }) => {
      const file = UNIFORM_FILES[0] ?? "";
      await identify(directory);
      await mkdir(path.join(directory, path.dirname(file)), { recursive: true });
      await writeFile(path.join(directory, file), "changed\n");
      await run("git", ["-C", directory, "add", "."]);
      await run("git", ["-C", directory, "commit", "--message", "Touch a uniform file"]);
      await run("git", ["-C", directory, "push", "--quiet"]);
      return { output: "answered the thread", tokensUsed: tokenCount(1_000) };
    };

    it("reverts the push and reports which uniform file it touched", async () => {
      const { directory, hosted, headCommit } = await hostedProject();
      const sandbox = testSandbox(touchesUniformFile, headIsBranch);

      const result = await applyReviewOn(sandbox, directory);

      assert.deepEqual(result, {
        kind: "uniform-files-reverted",
        files: [UNIFORM_FILES[0]],
        tokensUsed: tokenCount(1_000),
        discoveries: [],
        discoveriesDropped: 0,
      });
      assert.equal(await headOf(hosted, BRANCH), headCommit);
    });

    it("names every uniform file touched, in UNIFORM_FILES's own order rather than the diff's", async () => {
      const { directory } = await hostedProject();
      const [first, second] = UNIFORM_FILES;
      const sandbox = testSandbox(async ({ directory: mounted }) => {
        await identify(mounted);
        for (const file of [second, first]) {
          await mkdir(path.join(mounted, path.dirname(file ?? "")), { recursive: true });
          await writeFile(path.join(mounted, file ?? ""), "changed\n");
        }
        await run("git", ["-C", mounted, "add", "."]);
        await run("git", ["-C", mounted, "commit", "--message", "Touch two uniform files"]);
        await run("git", ["-C", mounted, "push", "--quiet"]);
        return { output: "", tokensUsed: tokenCount(0) };
      }, headIsBranch);

      const result = await applyReviewOn(sandbox, directory);

      assert.deepEqual(variant(result, "uniform-files-reverted")?.files, [first, second]);
    });

    it("never reverts, and never reports the touch, on the manager's own project", async () => {
      const { directory, hosted } = await hostedProject();
      let pushed = "";
      const sandbox = testSandbox(async (request) => {
        const outcome = await touchesUniformFile(request);
        pushed = await headOf(request.directory);
        return outcome;
      }, headIsBranch);

      const result = await sandbox.applyReview({ image: TEST_IMAGE,
        ticket: APPLY_REVIEW_TICKET,
        checkout: directory,
        spendCeiling: CEILING,
        manager: true,
      });

      assert.equal(result.kind, "finished");
      assert.equal(await headOf(hosted, BRANCH), pushed);
    });

    it("never reverts a push the repo host rejected for a moved branch, since forcing it back would erase whatever actually landed there instead", async () => {
      const { directory, hosted } = await hostedProject();
      const report = "Push rejected: the branch moved under me.";
      let pushed = "";
      const sandbox = testSandbox(async (request) => {
        await touchesUniformFile(request);
        pushed = await headOf(request.directory);
        return { output: report, ...branchMovedSaying(MOVED_HEAD), tokensUsed: tokenCount(0) };
      }, headIsBranch);

      const result = await applyReviewOn(sandbox, directory);

      assert.equal(result.kind, "gave-up");
      assert.equal(await headOf(hosted, BRANCH), pushed);
    });
  });

  /**
   * `headIsBranch` stands in for the pull request head lookup in every test
   * above; these three exercise the factory's own default instead — `gh pr
   * view`, read by the adapter's private `pullRequestHeadFrom` — through a
   * stubbed `gh` on PATH, the same way the git half of every other run is
   * tested through the port rather than against the function directly.
   */
  describe("looking the head branch up through gh, the factory's own default", () => {
    it("mounts the branch gh names as the pull request's head", async (t) => {
      const { directory, headCommit } = await hostedProject();
      const gh = await recordingGh(
        t,
        `echo '${JSON.stringify({ headRefName: BRANCH, isCrossRepository: false })}'`,
      );
      let at = "";
      const sandbox = testSandbox(async ({ directory: mounted }) => {
        at = await headOf(mounted);
        return { output: "", tokensUsed: tokenCount(0) };
      });

      await applyReviewOn(sandbox, directory);

      const [call] = await gh.calls();
      assert.deepEqual(call, [
        "pr",
        "view",
        APPLY_REVIEW_TICKET.pullRequest.url,
        "--json",
        "headRefName,isCrossRepository",
      ]);
      assert.equal(at, headCommit);
    });

    it("refuses a pull request opened from a fork, whose head the checkout's remote does not have", async (t) => {
      const { directory } = await hostedProject();
      await recordingGh(
        t,
        `echo '${JSON.stringify({ headRefName: BRANCH, isCrossRepository: true })}'`,
      );
      let started = false;
      const sandbox = testSandbox(async () => {
        started = true;
        return { output: "", tokensUsed: tokenCount(0) };
      });

      await assert.rejects(applyReviewOn(sandbox, directory), /its own repo/);
      assert.equal(started, false);
    });

    /**
     * The guard is `isCrossRepository !== false`, so a `gh --json` output that
     * silently dropped the field must fail closed the same way a fork does,
     * not fail open by treating the missing field as `false`.
     */
    it("refuses an answer that does not say whether the pull request is from a fork", async (t) => {
      const { directory } = await hostedProject();
      await recordingGh(t, `echo '${JSON.stringify({ headRefName: BRANCH })}'`);
      let started = false;
      const sandbox = testSandbox(async () => {
        started = true;
        return { output: "", tokensUsed: tokenCount(0) };
      });

      await assert.rejects(applyReviewOn(sandbox, directory), /its own repo/);
      assert.equal(started, false);
    });

    for (const headRefName of [undefined, 7, "not a branch.."]) {
      it(`refuses a head branch of ${JSON.stringify(headRefName)}`, async (t) => {
        const { directory } = await hostedProject();
        await recordingGh(
          t,
          `echo '${JSON.stringify({ headRefName, isCrossRepository: false })}'`,
        );
        let started = false;
        const sandbox = testSandbox(async () => {
          started = true;
          return { output: "", tokensUsed: tokenCount(0) };
        });

        await assert.rejects(
          applyReviewOn(sandbox, directory),
          /no usable head branch/,
        );
        assert.equal(started, false);
      });
    }
  });
});

const REBASE_TICKET: RebaseTicket = {
  repo: repoSlug("nadav-alon/pilot"),
  number: issueNumber(44),
  title: "Rebase the draft pull request for #7",
  pullRequest: {
    kind: "rebase",
    url: pullRequestUrl("https://github.com/nadav-alon/pilot/pull/12"),
  },
};

/** Asks `sandbox` to rebase `REBASE_TICKET`, against `directory`. */
function rebaseOn(sandbox: Sandbox, directory: Checkout, image: ImageTag = TEST_IMAGE) {
  return sandbox.rebase({
    ticket: REBASE_TICKET,
    checkout: directory,
    spendCeiling: CEILING,
    image,
  });
}

describe("containerSandbox.rebase", () => {
  it("mounts a clone of its own, read-write, on the pull request's head branch as the repo host has it", async () => {
    const { directory, headCommit } = await hostedProject();
    const seen: { mounted: string; mount: Mount; on: string; at: string }[] = [];
    const sandbox = testSandbox(async ({ directory: mounted, mount }) => {
      seen.push({
        mounted,
        mount,
        on: (await run("git", ["-C", mounted, "branch", "--show-current"])).stdout.trim(),
        at: await headOf(mounted),
      });
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await rebaseOn(sandbox, directory);

    assert.equal(seen.length, 1);
    assert.notEqual(seen[0]?.mounted, directory);
    assert.equal(seen[0]?.mount, "rw");
    assert.equal(seen[0]?.on, BRANCH);
    assert.equal(seen[0]?.at, headCommit);
  });

  it("looks the head branch up from the ticket's own pull request", async () => {
    const { directory } = await hostedProject();
    const asked: string[] = [];
    const sandbox = testSandbox(
      async () => ({ output: "", tokensUsed: tokenCount(0) }),
      async (pullRequest) => {
        asked.push(pullRequest);
        return branch(BRANCH);
      },
    );

    await rebaseOn(sandbox, directory);

    assert.deepEqual(asked, [REBASE_TICKET.pullRequest.url]);
  });

  it("leaves the branch tracking the repo host, so the agent's force-push lands on the pull request", async () => {
    const { directory, hosted } = await hostedProject();
    let pushed = "";
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      await identify(mounted);
      await writeFile(path.join(mounted, "rebased.md"), "rebased\n");
      await run("git", ["-C", mounted, "add", "."]);
      // A rebase rewrites history, so a plain push would be non-fast-forward
      // and rejected; only a force-push with `--force-with-lease` lands.
      await run("git", ["-C", mounted, "commit", "--amend", "--message", "Rebase"]);
      await run("git", ["-C", mounted, "push", "--quiet", "--force-with-lease"]);
      pushed = await headOf(mounted);
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await rebaseOn(sandbox, directory);

    assert.equal(await headOf(hosted, BRANCH), pushed);
  });

  it("fetches no branch back and creates none in the checkout, whatever the agent does", async () => {
    const { directory } = await hostedProject();
    const before = await headOf(directory);
    const sandbox = testSandbox(agentCommitting(["rebased.md"]), headIsBranch);

    await rebaseOn(sandbox, directory);

    assert.deepEqual(await branchesIn(directory), ["main"]);
    assert.equal(await headOf(directory), before);
  });

  it("names the pull request, invokes the rebase-pr skill on it, and says the run is unattended", async () => {
    const { directory } = await hostedProject();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await rebaseOn(sandbox, directory);

    assert.ok(asked.includes(`/rebase-pr ${REBASE_TICKET.pullRequest.url}`), asked);
    assert.match(asked, new RegExp(`already checked out on ${REBASE_TICKET.pullRequest.url}'s head branch, tracking it`));
    assert.match(asked, /unattended/);
  });

  /** The rationale for this asymmetry with the apply-review prompt is on `rebasePromptFor` itself. */
  it("asks for one force-push at the end", async () => {
    const { directory } = await hostedProject();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await rebaseOn(sandbox, directory);

    assert.match(asked, /force-push with `--force-with-lease`/);
  });

  it("tells the agent the four discovery kinds, the path and shape to file one, and the one-suggestion limit", async () => {
    const { directory } = await hostedProject();
    let asked = "";
    const sandbox = testSandbox(async ({ prompt }) => {
      asked = prompt;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await rebaseOn(sandbox, directory);

    assertDiscoveryInstructions(asked);
  });

  it("passes the model to the agent CLI", async () => {
    const { directory } = await hostedProject();
    let seen: string | undefined;
    const sandbox = testSandbox(async ({ model }) => {
      seen = model;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await sandbox.rebase({ image: TEST_IMAGE,
      ticket: REBASE_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("opus"),
    });

    assert.equal(seen, "opus");
  });

  it("asks the agent CLI for no model when none was given", async () => {
    const { directory } = await hostedProject();
    let seen: string | undefined = "unset";
    const sandbox = testSandbox(async ({ model }) => {
      seen = model;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await rebaseOn(sandbox, directory);

    assert.equal(seen, undefined);
  });

  it("returns the agent's own output and what the run cost", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => ({
      output: "rebased onto main, 1 conflict resolved",
      tokensUsed: tokenCount(9_000),
    }), headIsBranch);

    const result = await rebaseOn(sandbox, directory);

    assert.deepEqual(result, {
      kind: "finished",
      output: "rebased onto main, 1 conflict resolved",
      tokensUsed: tokenCount(9_000),
      discoveries: [],
      discoveriesDropped: 0,
    });
  });

  it("reports a failed agent rather than throwing", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => {
      throw new Error("could not resolve the conflict");
    }, headIsBranch);

    const result = await rebaseOn(sandbox, directory);

    assert.equal(result.kind, "gave-up");
    assert.match(variant(result, "gave-up")?.reason ?? "", /could not resolve the conflict/);
    assert.equal(variant(result, "gave-up")?.movedHead, undefined);
  });

  it("reports a push rejected because the branch moved as gave-up, carrying the moved head", async () => {
    const { directory } = await hostedProject();
    const report = "Push rejected: the branch moved under me.";
    const sandbox = testSandbox(async () => ({
      output: report,
      ...branchMovedSaying(MOVED_HEAD),
      tokensUsed: tokenCount(500),
    }), headIsBranch);

    const result = await rebaseOn(sandbox, directory);

    assert.equal(result.kind, "gave-up");
    const gaveUp = variant(result, "gave-up");
    assert.equal(gaveUp?.movedHead, commitSha(MOVED_HEAD));
    assert.match(gaveUp?.reason ?? "", new RegExp(MOVED_HEAD));
    assert.equal(gaveUp?.output, report);
    assert.equal(result.tokensUsed, tokenCount(500));
  });

  it("gives up without a moved head when the agent named it by an abbreviated hash", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => ({
      output: "Push rejected.",
      ...branchMovedSaying("abc1234"),
      tokensUsed: tokenCount(0),
    }), headIsBranch);

    const result = await rebaseOn(sandbox, directory);

    assert.equal(result.kind, "gave-up");
    assert.equal(variant(result, "gave-up")?.movedHead, undefined);
  });

  it("reports a limit refusal as an apply-review run does", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => ({
      output: LIMIT_REFUSAL,
      tokensUsed: tokenCount(0),
      failure: "Command failed: docker run",
    }), headIsBranch);

    const result = await rebaseOn(sandbox, directory);

    assert.deepEqual(result, {
      kind: "limit-refused",
      words: LIMIT_REFUSAL,
      tokensUsed: tokenCount(0),
      discoveries: [],
      discoveriesDropped: 0,
    });
  });

  it("reports a provider failure as an apply-review run does", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => PROVIDER_FAILED_RUN, headIsBranch);

    const result = await rebaseOn(sandbox, directory);

    assert.deepEqual(result, {
      kind: "provider-failed",
      words: PROVIDER_FAILURE_JSON_RESULT,
      tokensUsed: tokenCount(0),
      discoveries: [],
      discoveriesDropped: 0,
    });
  });

  it("reports a model refusal as an apply-review run does, naming the model and the CLI's words, told apart from a limit refusal", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(
      async () => ({
        output: MODEL_REFUSAL_WORDS,
        tokensUsed: tokenCount(0),
        failure: "Command failed: docker run",
        modelRefused: MODEL_REFUSAL_WORDS,
      }),
      headIsBranch,
    );

    const result = await sandbox.rebase({ image: TEST_IMAGE,
      ticket: REBASE_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
      model: modelName("this-model-does-not-exist-xyz"),
    });

    assert.deepEqual(result, {
      kind: "model-refused",
      refusal: {
        model: modelName("this-model-does-not-exist-xyz"),
        words: MODEL_REFUSAL_WORDS,
      },
      tokensUsed: tokenCount(0),
      discoveries: [],
      discoveriesDropped: 0,
    });
  });

  it("rejects, starting no agent, when the head branch cannot be looked up", async () => {
    const { directory } = await hostedProject();
    let started = false;
    const sandbox = testSandbox(
      async () => {
        started = true;
        return { output: "", tokensUsed: tokenCount(0) };
      },
      async () => {
        throw new Error("gh: no pull request found");
      },
    );

    await assert.rejects(rebaseOn(sandbox, directory), /no pull request found/);
    assert.equal(started, false);
  });

  it("rejects as an infrastructure failure when the agent never ran", async () => {
    const { directory } = await hostedProject();
    const sandbox = testSandbox(async () => {
      throw new AgentNeverRan("docker is not running");
    }, headIsBranch);

    await assert.rejects(rebaseOn(sandbox, directory), AgentNeverRan);
  });

  it("takes the clone away once the run ends", async () => {
    const { directory } = await hostedProject();
    let clone = "";
    const sandbox = testSandbox(async ({ directory: mounted }) => {
      clone = mounted;
      return { output: "", tokensUsed: tokenCount(0) };
    }, headIsBranch);

    await rebaseOn(sandbox, directory);

    assert.equal(await exists(clone), false);
  });

  describe("a push that touches a uniform file", () => {
    /** An agent that amends the tip commit to touch `UNIFORM_FILES[0]` and force-pushes it. */
    const touchesUniformFile: Container = async ({ directory }) => {
      const file = UNIFORM_FILES[0] ?? "";
      await identify(directory);
      await mkdir(path.join(directory, path.dirname(file)), { recursive: true });
      await writeFile(path.join(directory, file), "changed\n");
      await run("git", ["-C", directory, "add", "."]);
      await run("git", ["-C", directory, "commit", "--amend", "--message", "Rebase, touching a uniform file"]);
      await run("git", ["-C", directory, "push", "--quiet", "--force-with-lease"]);
      return { output: "rebased", tokensUsed: tokenCount(1_000) };
    };

    it("reverts the push and reports which uniform file it touched", async () => {
      const { directory, hosted, headCommit } = await hostedProject();
      const sandbox = testSandbox(touchesUniformFile, headIsBranch);

      const result = await rebaseOn(sandbox, directory);

      assert.deepEqual(result, {
        kind: "uniform-files-reverted",
        files: [UNIFORM_FILES[0]],
        tokensUsed: tokenCount(1_000),
        discoveries: [],
        discoveriesDropped: 0,
      });
      assert.equal(await headOf(hosted, BRANCH), headCommit);
    });

    it("never reverts, and never reports the touch, on the manager's own project", async () => {
      const { directory, hosted } = await hostedProject();
      let pushed = "";
      const sandbox = testSandbox(async (request) => {
        const outcome = await touchesUniformFile(request);
        pushed = await headOf(request.directory);
        return outcome;
      }, headIsBranch);

      const result = await sandbox.rebase({ image: TEST_IMAGE,
        ticket: REBASE_TICKET,
        checkout: directory,
        spendCeiling: CEILING,
        manager: true,
      });

      assert.equal(result.kind, "finished");
      assert.equal(await headOf(hosted, BRANCH), pushed);
    });

    it("never reverts a push the repo host rejected for a moved branch, since forcing it back would erase whatever actually landed there instead", async () => {
      const { directory, hosted } = await hostedProject();
      const report = "Push rejected: the branch moved under me.";
      let pushed = "";
      const sandbox = testSandbox(async (request) => {
        await touchesUniformFile(request);
        pushed = await headOf(request.directory);
        return { output: report, ...branchMovedSaying(MOVED_HEAD), tokensUsed: tokenCount(0) };
      }, headIsBranch);

      const result = await rebaseOn(sandbox, directory);

      assert.equal(result.kind, "gave-up");
      assert.equal(await headOf(hosted, BRANCH), pushed);
    });

    it("stays finished when a clean rebase's own replay touches nothing, even though the base it rebased onto touched a uniform file", async () => {
      const { directory, hosted } = await hostedProject();
      const file = UNIFORM_FILES[0] ?? "";
      await mkdir(path.join(directory, path.dirname(file)), { recursive: true });
      await writeFile(path.join(directory, file), "changed on main\n");
      await run("git", ["-C", directory, "add", "."]);
      await run("git", ["-C", directory, "commit", "--message", "Touch a uniform file on main"]);
      await run("git", ["-C", directory, "push", "--quiet", "origin", "main"]);

      const sandbox = testSandbox(async ({ directory: mounted }) => {
        await identify(mounted);
        await run("git", ["-C", mounted, "rebase", "origin/main"]);
        await run("git", ["-C", mounted, "push", "--quiet", "--force-with-lease"]);
        return { output: "rebased onto main", tokensUsed: tokenCount(1_000) };
      }, headIsBranch);

      const result = await rebaseOn(sandbox, directory);

      assert.equal(result.kind, "finished");
      assert.notEqual(await headOf(hosted, BRANCH), await headOf(directory, "main"));
    });

    /**
     * A `git` first on PATH whose `ls-remote` fails with `message`, the rest
     * passed through. Only switched on once the agent is done, so the agent's
     * own push never goes through it — which makes these tests depend on none
     * of this file's tests running concurrently.
     */
    async function failingLsRemote(t: TestContext, message: string) {
      const realPath = process.env["PATH"];
      const fake = await mkdtemp(path.join(tmpdir(), "sandbox-fake-git-"));
      await writeFile(
        path.join(fake, "git"),
        [
          "#!/bin/sh",
          `for argument in "$@"; do`,
          `  if [ "$argument" = ls-remote ]; then`,
          `    echo "${message}" >&2`,
          `    exit 128`,
          `  fi`,
          `done`,
          `PATH='${(realPath ?? "").replaceAll("'", "'\\''")}' exec git "$@"`,
        ].join("\n"),
        { mode: 0o755 },
      );
      t.after(async () => {
        process.env["PATH"] = realPath;
        await rm(fake, { recursive: true, force: true });
      });
      return () => {
        process.env["PATH"] = `${fake}:${realPath}`;
      };
    }

    const NO_USERNAME = "fatal: could not read Username for 'https://github.com': No such device or address";

    it("keeps the agent's outcome, with the skipped check on it, when the post-run read of the repo host has no credential", async (t) => {
      const { directory } = await hostedProject();
      const switchOn = await failingLsRemote(t, NO_USERNAME);
      const sandbox = testSandbox(
        async (request) => {
          await touchesUniformFile(request);
          switchOn();
          return { output: "rebased", tokensUsed: tokenCount(1_000) };
        },
        headIsBranch,
        undefined,
        milliseconds(0),
      );

      const result = await rebaseOn(sandbox, directory);

      assert.equal(result.kind, "finished");
      assert.match(result.postRunCheckSkipped?.reason ?? "", /no credential to authenticate with/);
      assert.match(result.postRunCheckSkipped?.reason ?? "", /not reverted/);
    });

    it("carries the skipped check on an outcome that is not finished", async (t) => {
      const { directory } = await hostedProject();
      const switchOn = await failingLsRemote(t, NO_USERNAME);
      const sandbox = testSandbox(
        async (request) => {
          await touchesUniformFile(request);
          switchOn();
          throw new Error("the agent gave up");
        },
        headIsBranch,
        undefined,
        milliseconds(0),
      );

      const result = await rebaseOn(sandbox, directory);

      assert.equal(result.kind, "gave-up");
      assert.match(result.postRunCheckSkipped?.reason ?? "", /no credential to authenticate with/);
    });

    it("still throws when the post-run read fails for a reason other than a missing credential", async (t) => {
      const { directory } = await hostedProject();
      const switchOn = await failingLsRemote(t, "fatal: Authentication failed for 'https://github.com/'");
      const sandbox = testSandbox(
        async (request) => {
          await touchesUniformFile(request);
          switchOn();
          return { output: "rebased", tokensUsed: tokenCount(1_000) };
        },
        headIsBranch,
        undefined,
        milliseconds(0),
      );

      await assert.rejects(rebaseOn(sandbox, directory), /Authentication failed/);
    });

    it("neither pushes nor leases when the agent's own commit touching a uniform file never reached the repo host", async () => {
      const { directory, hosted, headCommit } = await hostedProject();
      const sandbox = testSandbox(async ({ directory: mounted }) => {
        const file = UNIFORM_FILES[0] ?? "";
        await identify(mounted);
        await mkdir(path.join(mounted, path.dirname(file)), { recursive: true });
        await writeFile(path.join(mounted, file), "changed\n");
        await run("git", ["-C", mounted, "add", "."]);
        await run("git", ["-C", mounted, "commit", "--message", "Committed, never pushed"]);
        return { output: "gave up before pushing", tokensUsed: tokenCount(500) };
      }, headIsBranch);

      const result = await rebaseOn(sandbox, directory);

      assert.equal(result.kind, "uniform-files-reverted");
      assert.deepEqual(variant(result, "uniform-files-reverted")?.files, [UNIFORM_FILES[0]]);
      assert.equal(variant(result, "uniform-files-reverted")?.notReverted, undefined);
      assert.equal(await headOf(hosted, BRANCH), headCommit);
    });

    it("reports the revert failed, rather than throwing, when the force-back push cannot land", async (t) => {
      const { directory, hosted } = await hostedProject();
      const refsHeads = path.join(hosted, "refs", "heads");
      t.after(() => chmod(refsHeads, 0o755));
      let touched = "";
      const sandbox = testSandbox(async (request) => {
        const outcome = await touchesUniformFile(request);
        touched = await headOf(hosted, BRANCH);
        // Blocks the ref update `--force-with-lease` needs to make, deterministically
        // failing the revert push without racing a second one against it.
        await chmod(refsHeads, 0o555);
        return outcome;
      }, headIsBranch);

      const result = await rebaseOn(sandbox, directory);

      assert.equal(result.kind, "uniform-files-reverted");
      assert.notEqual(variant(result, "uniform-files-reverted")?.notReverted, undefined);
      await chmod(refsHeads, 0o755);
      assert.equal(await headOf(hosted, BRANCH), touched);
    });
  });
});

/**
 * `containerSandbox()`'s own default: `dockerContainerIn`, plus the four
 * functions behind it — the command builder, the two readers of what came
 * back, and the check for whether docker ran at all. None of the four is
 * exported, since nothing outside this module calls them by name; these
 * tests reach them the way any real caller does, by leaving the factory's
 * first argument at its default with a `docker` stubbed onto `PATH`,
 * recording how it was called and answering however the test needs.
 */
describe("containerSandbox with the real docker container", () => {
  /**
   * Sets the credentials `dockerContainerIn` checks before it will run docker
   * at all, restored once the test ends. A review also needs
   * `GH_REVIEW_TOKEN` — see `Mount` in container-sandbox.ts.
   */
  function withCredential(t: TestContext, mount: Mount = "rw"): void {
    const names =
      mount === "ro"
        ? ["CLAUDE_CODE_OAUTH_TOKEN", "GH_REVIEW_TOKEN"]
        : ["CLAUDE_CODE_OAUTH_TOKEN"];
    const saved = new Map(names.map((name) => [name, process.env[name]]));
    for (const name of names) {
      process.env[name] = "test-token";
    }
    t.after(() => {
      for (const [name, value] of saved) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });
  }

  /** Shell-quotes `text` for embedding in a single-quoted script argument. */
  function shQuote(text: string): string {
    return `'${text.replace(/'/g, `'\\''`)}'`;
  }

  /** A `docker` stub script that answers every invocation with `stdout`/`stderr` and exits `code`. */
  function dockerAnswering(stdout: string, stderr = "", code = 0): string {
    return [
      `printf '%s' ${shQuote(stdout)}`,
      ...(stderr === "" ? [] : [`printf '%s' ${shQuote(stderr)} >&2`]),
      `exit ${code}`,
    ].join("\n");
  }

  /** Every value a `--volume` flag was given in `call`, in the order docker sees them. */
  function volumesOf(call: string[] | undefined): string[] {
    return (call ?? []).flatMap((argument, at) =>
      argument === "--volume" ? [call?.[at + 1] ?? ""] : [],
    );
  }

  /** Whether `call` mounts anything at the agent CLI's own log location. */
  function mountsTranscripts(call: string[] | undefined): boolean {
    return volumesOf(call).some((volume) =>
      volume.endsWith(":/home/node/.claude/projects"),
    );
  }

  /** Whether `call` mounts anything, writable, at the agent's discoveries location. */
  function mountsDiscoveries(call: string[] | undefined): boolean {
    return volumesOf(call).some((volume) => volume.endsWith(":/discoveries"));
  }

  /**
   * Runs `operation` against a docker stub that answers every invocation as
   * `answer` (built with `dockerAnswering`), under the credential `mount`
   * implies (a review needs "ro"; everything else needs "rw", the default).
   * Returns the operation's result and the clone it ran against, alongside
   * the record of how docker was called.
   */
  async function runWithDocker<T>(
    t: TestContext,
    answer: string,
    operation: (sandbox: Sandbox, directory: Checkout) => Promise<T>,
    mount: Mount = "rw",
  ): Promise<{ result: T; directory: Checkout; docker: RecordedDocker }> {
    withCredential(t, mount);
    const directory = await project();
    const docker = await recordingDocker(t, answer);
    const result = await operation(testSandbox(), directory);
    return { result, directory, docker };
  }



  describe("provider usage in the stream", () => {
    const EVENT = readFileSync(new URL("./fixtures/rate-limit-event.jsonl", import.meta.url), "utf8").trim();
    const RESULT = JSON.stringify({ type: "result", subtype: "success", result: "" });

    const EVENT_AT = Date.parse("2026-12-12T13:58:03.520Z");
    const stored = (observedAt: number, percentage: number): UsageObservation => ({
      usedPercentage: usedPercentage(percentage),
      resetsAt: epochSeconds(1_800_000_000),
      observedAt: epochMilliseconds(observedAt),
    });

    /** The captured event with its weekly window removed, so it reports only five_hour. */
    function fiveHourOnly(): string {
      const event = JSON.parse(EVENT) as { rate_limit_info: { unifiedWindows: Record<string, unknown> } };
      delete event.rate_limit_info.unifiedWindows["seven_day"];
      return JSON.stringify(event);
    }

    async function runIn(
      t: TestContext,
      stream: string,
      seed?: Parameters<typeof recordUsage>[1],
      script: string = dockerAnswering(stream),
    ): Promise<{ home: string; outcome: RunOutcome }> {
      withCredential(t);
      const directory = await project();
      await recordingDocker(t, script);
      const home = await tempHome("usage-run");
      if (seed !== undefined) recordUsage(home, seed);
      const outcome = await containerSandbox(undefined, undefined, home).run({
        image: TEST_IMAGE,
        ticket: TICKET,
        checkout: directory,
        spendCeiling: CEILING,
      });
      return { home, outcome };
    }

    it("leaves each reported window in usage.json", async (t) => {
      const { home } = await runIn(t, `${EVENT}\n${RESULT}\n`);
      const snapshot = readUsageSnapshot(home);
      assert.equal(snapshot.fiveHour?.usedPercentage, 37);
      assert.equal(snapshot.weekly?.resetsAt, 1797120000);
      assert.equal(snapshot.weekly?.observedAt, Date.parse("2026-12-12T13:58:03.520Z"));
    });

    it("replaces an older stored window with the stream's newer one", async (t) => {
      const { home } = await runIn(t, `${EVENT}\n${RESULT}\n`, { fiveHour: stored(1_000, 90) });
      assert.equal(readUsageSnapshot(home).fiveHour?.usedPercentage, 37);
      assert.equal(readUsageSnapshot(home).fiveHour?.observedAt, EVENT_AT);
    });

    it("keeps a newer stored window over an older event", async (t) => {
      const newer = stored(EVENT_AT + 1_000_000, 90);
      const { home } = await runIn(t, `${EVENT}\n${RESULT}\n`, { fiveHour: newer });
      assert.deepEqual(readUsageSnapshot(home).fiveHour, newer);
      assert.equal(readUsageSnapshot(home).weekly?.usedPercentage, 37);
    });

    it("keeps a stored weekly window when the event reports only five_hour", async (t) => {
      const weekly = stored(1_000, 55);
      const { home } = await runIn(t, `${fiveHourOnly()}\n${RESULT}\n`, { weekly });
      assert.deepEqual(readUsageSnapshot(home).weekly, weekly);
      assert.equal(readUsageSnapshot(home).fiveHour?.usedPercentage, 37);
    });

    it("leaves a seeded usage.json as it was when the stream has no rate_limit_event", async (t) => {
      const seed = { fiveHour: stored(1_000, 90), weekly: stored(1_000, 55) };
      const { home } = await runIn(t, `${RESULT}\n`, seed);
      assert.deepEqual(readUsageSnapshot(home), seed);
    });

    it("reads an event with no trailing newline", async (t) => {
      const { home } = await runIn(t, EVENT);
      assert.equal(readUsageSnapshot(home).fiveHour?.usedPercentage, 37);
    });

    it("reads an event split mid-line across chunks", async (t) => {
      const cut = Math.floor(EVENT.length / 2);
      const script = [
        `printf '%s' ${shQuote(EVENT.slice(0, cut))}`,
        "sleep 0.3",
        `printf '%s\\n%s\\n' ${shQuote(EVENT.slice(cut))} ${shQuote(RESULT)}`,
        "exit 0",
      ].join("\n");
      const { home } = await runIn(t, "", undefined, script);
      assert.equal(readUsageSnapshot(home).fiveHour?.usedPercentage, 37);
    });

    it("leaves usage.json alone when the stream has no rate_limit_event, and the outcome the same", async (t) => {
      const withEvent = await runIn(t, `${EVENT}\n${RESULT}\n`);
      const without = await runIn(t, `${RESULT}\n`);
      assert.deepEqual(readUsageSnapshot(without.home), {});
      assert.equal(without.outcome.kind, withEvent.outcome.kind);
    });
  });
  it("mounts the clone read-write, asks for print mode and JSON output, and hands over the spend ceiling", async (t) => {
    const { directory, docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, checkoutDirectory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: checkoutDirectory,
          spendCeiling: usd(2.5),
        }),
    );

    const [call] = await docker.calls();
    assert.equal(call?.[0], "run");
    assert.ok(call?.includes("--rm"));
    assert.ok(call?.includes("--print"));
    assert.equal(call?.[(call.indexOf("--output-format") ?? -1) + 1], "stream-json");
    assert.ok(call?.includes("--verbose"));
    assert.ok(!call?.includes("--include-partial-messages"));
    assert.deepEqual(
      JSON.parse(valueOf(call, "--json-schema") ?? "null"),
      JSON.parse(JSON.stringify(RUN_ANSWER_SCHEMA)),
    );
    const volume = valueOf(call, "--volume") ?? "";
    const [mounted] = volume.split(":");
    assert.notEqual(mounted, directory, "must mount the clone, not the checkout");
    assert.ok(volume.endsWith(":/repo"), "a run mounts read-write, with no :ro suffix");
    const ceiling = call?.indexOf("--max-budget-usd") ?? -1;
    assert.notEqual(ceiling, -1);
    assert.equal(call?.[ceiling + 1], "2.5");
  });

  /**
   * `--rm` with no name leaves nothing for `dockerContainerIn` to `docker kill`
   * once `attempt`'s idle watchdog aborts — this is the other half of that
   * backstop, and it fails as quietly as the three flags this test's sibling
   * already checks: a `--cidfile` that stopped being passed would leave a
   * stalled run's container to run forever, with nothing here to say so.
   */
  it("asks docker for a --cidfile, so a stalled run's container can be killed by id", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    const cidFile = valueOf(call, "--cidfile");
    assert.notEqual(cidFile, undefined);
    assert.ok(path.isAbsolute(cidFile ?? ""));
  });

  /**
   * A `docker` stub whose `run` writes the id `--cidfile` asked for, records
   * its own real pid against that id (in `SIDE_PROJECTS_TEST_PIDMAP`, an env
   * var this process sets so the child inherits it), and then hangs — a
   * stand-in for an API response that stalls. Its `kill` looks the id back up
   * and sends the real container process a real `SIGKILL`, the same way a
   * real `docker kill` would actually stop the real container: this is what
   * lets a test drive `dockerContainerIn`'s own kill through to a process that
   * is actually gone, rather than merely asserting the argument list.
   *
   * `exec sleep 600` rather than a backgrounded one: replacing the shell
   * with `sleep` keeps them the same pid, so killing the pid this script
   * recorded kills the process actually blocking `execFile`, with nothing
   * left orphaned once it does.
   */
  const KILL_RELAY_DOCKER = `
if [ "$1" = "run" ]; then
  cidfile=""
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "--cidfile" ]; then cidfile="$arg"; fi
    prev="$arg"
  done
  id="cid-$$"
  printf '%s' "$id" > "$cidfile"
  echo "$id $$" >> "$SIDE_PROJECTS_TEST_PIDMAP"
  exec sleep 600
elif [ "$1" = "kill" ]; then
  id="$2"
  pid=$(awk -v id="$id" '$1==id{print $2}' "$SIDE_PROJECTS_TEST_PIDMAP")
  if [ -n "$pid" ]; then
    kill -KILL "$pid" 2>/dev/null
  fi
fi`;

  it("kills the real container process once a stalled run is aborted, and keeps the clone until it is gone", async (t) => {
    withCredential(t);
    const directory = await project();
    const pidmapDirectory = await mkdtemp(path.join(tmpdir(), "cidfile-pidmap-"));
    const pidmap = path.join(pidmapDirectory, "pidmap");
    await writeFile(pidmap, "");
    const previousPidmap = process.env["SIDE_PROJECTS_TEST_PIDMAP"];
    process.env["SIDE_PROJECTS_TEST_PIDMAP"] = pidmap;
    t.after(async () => {
      if (previousPidmap === undefined) {
        delete process.env["SIDE_PROJECTS_TEST_PIDMAP"];
      } else {
        process.env["SIDE_PROJECTS_TEST_PIDMAP"] = previousPidmap;
      }
      await rm(pidmapDirectory, { recursive: true, force: true });
    });
    const docker = await recordingDocker(t, KILL_RELAY_DOCKER);

    t.mock.timers.enable({ apis: ["setInterval", "Date"] });
    const run = testSandbox().run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    // Real wall-clock wait for the real `docker run` stub to have actually
    // started and recorded its pid, before advancing mocked time — the git
    // clone and branch bookkeeping `attempt` does first are real, unmocked
    // work, and how many event-loop turns that takes is not this test's to
    // guess at.
    for (let i = 0; i < 400; i++) {
      const recorded = await readFile(pidmap, "utf8").catch(() => "");
      if (recorded.trim() !== "") {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await advancePastStall(t);

    const result = await run;

    assert.equal(result.kind, "provider-failed");
    const calls = await docker.calls();
    assert.ok(
      calls.some((call) => call[0] === "kill"),
      "the stalled container's id was never handed to docker kill",
    );
    const runCall = calls.find((call) => call[0] === "run");
    const [clone] = (valueOf(runCall, "--volume") ?? "").split(":");
    assert.notEqual(clone, undefined, "no clone was ever mounted");
    assert.equal(
      await exists(clone ?? ""),
      false,
      "the clone was not removed once the real container was confirmed gone",
    );
  });

  it("passes no model argument when none is asked for", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    assert.ok(!call?.includes("--model"));
  });

  it("passes the model to the agent CLI as one argument, whatever it contains", async (t) => {
    const name = "opus;rm$(whoami)'x'|&";
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          model: modelName(name),
        }),
    );

    const [call] = await docker.calls();
    const flag = call?.indexOf("--model") ?? -1;
    assert.ok(
      flag > (call?.indexOf("--print") ?? -1),
      "--model must reach the CLI, not docker",
    );
    assert.equal(call?.[flag + 1], name);
    assert.equal(
      call?.filter((argument) => argument.includes("opus")).length,
      1,
    );
  });

  it("passes no effort argument when none is asked for", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        }),
    );

    const [call] = await docker.calls();
    assert.ok(!call?.includes("--effort"));
  });

  it("passes the effort to the agent CLI as its own argument after --effort", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          effort: effortLevel("high"),
        }),
    );

    const [call] = await docker.calls();
    const flag = call?.indexOf("--effort") ?? -1;
    assert.ok(flag > (call?.indexOf("--print") ?? -1), "--effort must reach the CLI, not docker");
    assert.equal(call?.[flag + 1], "high");
    assert.ok(!call?.includes("--model"), "an effort alone names no model");
  });

  it("passes effort and model together, each its own flag", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          model: modelName("opus"),
          effort: effortLevel("max"),
        }),
    );

    const [call] = await docker.calls();
    assert.equal(call?.[(call.indexOf("--model") ?? -1) + 1], "opus");
    assert.equal(call?.[(call.indexOf("--effort") ?? -1) + 1], "max");
  });

  it("passes a review's effort the same way a run's", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.review({
          image: TEST_IMAGE,
          ticket: REVIEW_TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          effort: effortLevel("low"),
        }),
      "ro",
    );

    const [call] = await docker.calls();
    assert.equal(call?.[(call.indexOf("--effort") ?? -1) + 1], "low");
  });

  /**
   * Half the enforcement a reviewer's inability to push relies on — see
   * `Mount` for the other half, the credential `envFor` forwards alongside it.
   */
  it("mounts a review's clone read-only and passes its model the same way", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.review({
          image: TEST_IMAGE,
          ticket: REVIEW_TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          model: modelName("opus"),
        }),
      "ro",
    );

    const [call] = await docker.calls();
    assert.equal(call?.[(call.indexOf("--model") ?? -1) + 1], "opus");
    assert.ok(valueOf(call, "--volume")?.endsWith(":/repo:ro"));
    assert.ok(call?.includes("--json-schema"), "a review answers against the same schema as a run");
    assert.ok(
      call?.includes("--permission-mode"),
      "no --permission-mode: a review denied Bash cannot even run gh to post its findings",
    );
  });

  it("gives a ux review Playwright MCP over --mcp-config, and no other kind", async (t) => {
    const answer = dockerAnswering(JSON.stringify({ result: "" }));
    const { docker } = await runWithDocker(
      t,
      answer,
      async (sandbox, directory) => {
        await sandbox.uxReview({ image: TEST_IMAGE,
          ticket: UX_REVIEW_TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        });
        await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
        await sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING });
        await sandbox.specReview({ image: TEST_IMAGE,
          ticket: SPEC_REVIEW_TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        });
      },
      "ro",
    );

    const [uxReview, ...others] = await docker.calls();
    const config = JSON.parse(valueOf(uxReview, "--mcp-config") ?? "null");
    assert.equal(config.mcpServers.playwright.command, "playwright-mcp");
    assert.ok(config.mcpServers.playwright.args.includes("--headless"));
    assert.ok(
      (uxReview?.indexOf("--mcp-config") ?? -1) > (uxReview?.indexOf("--print") ?? Infinity),
      "--mcp-config must reach the CLI, not docker",
    );
    assert.equal(others.length, 3);
    for (const call of others) {
      assert.equal(call.includes("--mcp-config"), false);
    }
  });

  it("mounts a ux review's clone writable, yet hands the container the review token as GH_TOKEN", async (t) => {
    const seenTokens = path.join(await mkdtemp(path.join(tmpdir(), "tokens-")), "seen");
    const saved = {
      GH_TOKEN: process.env["GH_TOKEN"],
      GITHUB_TOKEN: process.env["GITHUB_TOKEN"],
    };
    t.after(() => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    });
    process.env["GH_TOKEN"] = "developer-token";
    process.env["GITHUB_TOKEN"] = "developer-token";
    withCredential(t, "ro");
    process.env["GH_REVIEW_TOKEN"] = "review-token";
    const directory = await project();
    const docker = await recordingDocker(
      t,
      [
        `printf '%s %s\\n' "$GH_TOKEN" "$GITHUB_TOKEN" >> ${shQuote(seenTokens)}`,
        dockerAnswering(JSON.stringify({ result: "" })),
      ].join("\n"),
    );

    await testSandbox().uxReview({ image: TEST_IMAGE,
      ticket: UX_REVIEW_TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    const [call] = await docker.calls();
    assert.ok(volumesOf(call)[0]?.endsWith(":/repo"), "a ux review mounts read-write");
    assert.equal(await readFile(seenTokens, "utf8"), "review-token review-token\n");
  });

  it("forwards the same credential names to the container regardless of mount", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING }),
      "ro",
    );

    const [call] = await docker.calls();
    assert.ok(call?.includes("GH_TOKEN"));
    assert.ok(call?.includes("GITHUB_TOKEN"));
  });

  describe("a project's own run credential", () => {
    const NAMED = projectCredential("GH_TOKEN_PILOT");

    /** Sets `GH_TOKEN`, `GITHUB_TOKEN` and `GH_TOKEN_PILOT` to distinct values for one test, restoring them after. */
    function withTokens(t: TestContext, projectToken: string | undefined): void {
      const names = ["GH_TOKEN", "GITHUB_TOKEN", "GH_TOKEN_PILOT"];
      const saved = new Map(names.map((name) => [name, process.env[name]]));
      t.after(() => {
        for (const [name, value] of saved) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
      });
      process.env["GH_TOKEN"] = "developer-token";
      process.env["GITHUB_TOKEN"] = "developer-token";
      if (projectToken === undefined) {
        delete process.env["GH_TOKEN_PILOT"];
      } else {
        process.env["GH_TOKEN_PILOT"] = projectToken;
      }
    }

    /** The `GH_TOKEN GITHUB_TOKEN` pair every run in `docker` saw, one line per run. */
    async function runSeeing(
      t: TestContext,
      request: { projectCredential?: ProjectCredential },
    ): Promise<string> {
      const seen = path.join(await mkdtemp(path.join(tmpdir(), "tokens-")), "seen");
      withCredential(t);
      const directory = await project();
      await recordingDocker(
        t,
        [
          `printf '%s %s\\n' "$GH_TOKEN" "$GITHUB_TOKEN" >> ${shQuote(seen)}`,
          dockerAnswering(JSON.stringify({ result: "" })),
        ].join("\n"),
      );
      await testSandbox().run({
        image: TEST_IMAGE,
        ticket: TICKET,
        checkout: directory,
        spendCeiling: CEILING,
        ...request,
      });
      return readFile(seen, "utf8");
    }

    it("hands the container the project's token and not the developer's", async (t) => {
      withTokens(t, "pilot-token");

      const seen = await runSeeing(t, { projectCredential: NAMED });

      assert.equal(seen, "pilot-token pilot-token\n");
    });

    it("hands the container the developer's token when the project names none", async (t) => {
      withTokens(t, "pilot-token");

      const seen = await runSeeing(t, {});

      assert.equal(seen, "developer-token developer-token\n");
    });

    it("refuses to start rather than fall back to the developer's token when the named variable is unset", async (t) => {
      withTokens(t, undefined);

      await assert.rejects(
        runSeeing(t, { projectCredential: NAMED }),
        (error: unknown) => error instanceof AgentNeverRan && /GH_TOKEN_PILOT/.test(error.message),
      );
    });

    it("hands an apply-review and a rebase run's container the project's token and not the developer's", async (t) => {
      withTokens(t, "pilot-token");
      withCredential(t);
      const seen = path.join(await mkdtemp(path.join(tmpdir(), "tokens-")), "seen");
      await recordingDocker(
        t,
        [
          `printf '%s %s\\n' "$GH_TOKEN" "$GITHUB_TOKEN" >> ${shQuote(seen)}`,
          dockerAnswering(JSON.stringify({ result: "" })),
        ].join("\n"),
      );
      const sandbox = testSandbox(undefined, headIsBranch);
      const { directory } = await hostedProject();

      await sandbox.applyReview({
        ticket: APPLY_REVIEW_TICKET,
        checkout: directory,
        spendCeiling: CEILING,
        image: TEST_IMAGE,
        projectCredential: NAMED,
      });
      await sandbox.rebase({
        ticket: REBASE_TICKET,
        checkout: directory,
        spendCeiling: CEILING,
        image: TEST_IMAGE,
        projectCredential: NAMED,
      });

      assert.equal(await readFile(seen, "utf8"), "pilot-token pilot-token\npilot-token pilot-token\n");
    });
  });

  /**
   * Without `--permission-mode`, `--print` sends every permission question to
   * a host that is not there — `execFile` is not one — and the CLI denies the
   * lot. A run so refused still exits zero, so nothing downstream can tell it
   * apart from an agent that looked at the ticket and left it alone.
   */
  it("grants the agent its permissions, since no host is there to be asked", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    const mode = call?.indexOf("--permission-mode") ?? -1;
    assert.notEqual(
      mode,
      -1,
      "no --permission-mode: every Bash, Write and Edit call would be denied",
    );
    assert.equal(call?.[mode + 1], "bypassPermissions");
  });

  /**
   * A project's settings.json may demand the CLI's own sandbox, which the
   * image cannot provide: the CLI would exit 1 before its first tool call.
   */
  it("overrides the project's demand for the CLI's own sandbox, leaving its file as it was", async (t) => {
    const demanding = '{"sandbox":{"enabled":true,"failIfUnavailable":true}}\n';
    const { docker, directory } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      async (sandbox, directory) => {
        await mkdir(path.join(directory, ".claude"), { recursive: true });
        await writeFile(path.join(directory, ".claude", "settings.json"), demanding);
        await sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING });
      },
    );

    const [call] = await docker.calls();
    const settings = JSON.parse(valueOf(call, "--settings") ?? "null");
    assert.deepEqual(settings.sandbox, { enabled: false, failIfUnavailable: false });
    assert.equal(await readFile(path.join(directory, ".claude", "settings.json"), "utf8"), demanding);
  });

  it("passes the same override to a project with no settings file", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    const settings = JSON.parse(valueOf(call, "--settings") ?? "null");
    assert.deepEqual(settings.sandbox, { enabled: false, failIfUnavailable: false });
  });

  /**
   * `--permission-mode bypassPermissions` does not override a deny rule, and
   * a deny rule outranks any allow, so a rebase run can only force-push when
   * the project's own settings are not read for it. The deny rules that
   * protect the base branch are then the manager's to carry.
   */
  it("reads no project settings for a rebase run, which carries the manager's denies itself", async (t) => {
    withCredential(t);
    const { directory } = await hostedProject();
    const docker = await recordingDocker(t, dockerAnswering(JSON.stringify({ result: "" })));

    await rebaseOn(testSandbox(undefined, headIsBranch), directory);

    const [call] = await docker.calls();
    assert.equal(valueOf(call, "--setting-sources"), "user");
    const { deny } = JSON.parse(valueOf(call, "--settings") ?? "null").permissions;
    assert.ok(deny.includes("Bash(gh pr merge*)"));
  });

  it("still reads the project's settings for an apply-review run, which pushes plain", async (t) => {
    withCredential(t);
    const { directory } = await hostedProject();
    const docker = await recordingDocker(t, dockerAnswering(JSON.stringify({ result: "" })));

    await applyReviewOn(testSandbox(undefined, headIsBranch), directory);

    const [call] = await docker.calls();
    assert.equal(call?.includes("--setting-sources"), false);
  });

  it("still reads the project's settings for a plain run", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    assert.equal(call?.includes("--setting-sources"), false);
  });

  /**
   * The manager's own deny rules travel in `--settings`, so a project whose
   * settings.json denies nothing is refused a merge and a base-branch or
   * force push all the same.
   */
  it("refuses a plain run a merge, a push to the base branch and every force-push", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    const base = "main";
    assert.deepEqual(JSON.parse(valueOf(call, "--settings") ?? "null").permissions, {
      deny: [
        "Bash(gh pr merge*)",
        `Bash(git push origin ${base})`,
        `Bash(git push origin HEAD:${base})`,
        "Bash(git push --force*)",
      ],
    });
  });

  it("refuses a review the same four", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING }),
      "ro",
    );

    const [call] = await docker.calls();
    const base = "main";
    assert.deepEqual(JSON.parse(valueOf(call, "--settings") ?? "null").permissions.deny, [
      "Bash(gh pr merge*)",
      `Bash(git push origin ${base})`,
      `Bash(git push origin HEAD:${base})`,
      "Bash(git push --force*)",
    ]);
  });

  for (const kind of ["rebase", "apply-review"] as const) {
    it(`narrows the force-push rule to allow --force-with-lease for a ${kind} run`, async (t) => {
      withCredential(t);
      const { directory } = await hostedProject();
      const docker = await recordingDocker(t, dockerAnswering(JSON.stringify({ result: "" })));
      const sandbox = testSandbox(undefined, headIsBranch);

      await (kind === "rebase" ? rebaseOn(sandbox, directory) : applyReviewOn(sandbox, directory));

      const [call] = await docker.calls();
      const base = "main";
      assert.deepEqual(JSON.parse(valueOf(call, "--settings") ?? "null").permissions.deny, [
        "Bash(gh pr merge*)",
        `Bash(git push origin ${base})`,
        `Bash(git push origin HEAD:${base})`,
        "Bash(git push --force)",
        "Bash(git push --force *)",
      ]);
    });
  }

  /**
   * Unpinned, the container runs as the image's own user, and everything the
   * agent writes through the bind mount is owned by that uid rather than by
   * whoever started the run — invisible on a host whose developer happens to
   * be uid 1000, and on any other host a clone the developer cannot delete
   * afterwards.
   */
  it("pins the container to the uid and gid that started the run", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    const pin = call?.indexOf("--user") ?? -1;
    assert.notEqual(
      pin,
      -1,
      "no --user: the agent writes as the image's user rather than the developer's",
    );
    assert.equal(call?.[pin + 1], `${process.getuid?.()}:${process.getgid?.()}`);
  });

  /**
   * A manager started with `sudo` would pin the container to root and hand
   * the CLI a permission mode it refuses under root — arriving as exit 1
   * rather than one of docker's own codes, so every ticket that morning would
   * be handed back blaming an agent that never started. Refused outright
   * instead: the clone a root manager makes is `mkdtemp`'s 0700 and root's,
   * so uid 1000 could not read it either.
   */
  it("refuses to run at all when the manager itself is root", async (t) => {
    withCredential(t);
    const directory = await project();
    const { getuid, getgid } = process;
    process.getuid = () => 0;
    process.getgid = () => 0;
    t.after(() => {
      if (getuid) {
        process.getuid = getuid;
      }
      if (getgid) {
        process.getgid = getgid;
      }
    });

    await assert.rejects(
      testSandbox().run({ image: TEST_IMAGE,
        ticket: TICKET,
        checkout: directory,
        spendCeiling: CEILING,
      }),
      (error: Error) => error instanceof AgentNeverRan && /root/.test(error.message),
    );
  });

  it("mounts the transcript directory at the agent CLI's own log location", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    assert.ok(mountsTranscripts(call));
  });

  it("mounts the transcript directory writable even for a read-only review", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.review({
          image: TEST_IMAGE,
          ticket: REVIEW_TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        }),
      "ro",
    );

    const [call] = await docker.calls();
    assert.ok(mountsTranscripts(call));
    assert.ok(valueOf(call, "--volume")?.endsWith(":/repo:ro"));
    assert.ok(call?.includes("--json-schema"), "a review answers against the same schema as a run");
  });

  it("mounts each declared host directory read-only at its container path, for a run and for a review", async (t) => {
    const config = await mkdtemp(path.join(tmpdir(), "mount-config-"));
    const logs = await mkdtemp(path.join(tmpdir(), "mount-logs-"));
    const mounts = [
      { host: hostPath(config), container: containerPath("/mnt/config") },
      { host: hostPath(logs), container: containerPath("/mnt/logs") },
    ];
    const { docker: run } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING, mounts }),
    );
    const { docker: review } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING, mounts }),
      "ro",
    );

    for (const docker of [run, review]) {
      const [call] = await docker.calls();
      const volumes = volumesOf(call);
      assert.ok(volumes.includes(`${config}:/mnt/config:ro`));
      assert.ok(volumes.includes(`${logs}:/mnt/logs:ro`));
    }
  });

  it("mounts the declared directories writable, and names them in the prompt, for a run granted live-write only", async (t) => {
    const config = await mkdtemp(path.join(tmpdir(), "mount-config-"));
    const mounts = [{ host: hostPath(config), container: containerPath("/mnt/config") }];
    const ask = (mountsWritable?: true) =>
      runWithDocker(
        t,
        dockerAnswering(JSON.stringify({ result: "" })),
        (sandbox, directory) =>
          sandbox.run({
            image: TEST_IMAGE,
            ticket: TICKET,
            checkout: directory,
            spendCeiling: CEILING,
            mounts,
            ...(mountsWritable && { mountsWritable }),
          }),
      );
    const granted = (await (await ask(true)).docker.calls())[0];
    const ordinary = (await (await ask()).docker.calls())[0];

    assert.ok(volumesOf(granted).includes(`${config}:/mnt/config`));
    assert.ok(volumesOf(ordinary).includes(`${config}:/mnt/config:ro`));
    assert.match(valueOf(granted, "--print") ?? "", /`live-write`[^]*\/mnt\/config/);
    assert.doesNotMatch(valueOf(ordinary, "--print") ?? "", /live-write/);
  });

  it("refuses to start, naming the path, when a declared host directory does not exist", async (t) => {
    withCredential(t, "rw");
    const directory = await project();
    const docker = await recordingDocker(t, dockerAnswering(JSON.stringify({ result: "" })));
    const missing = path.join(TEST_HOME, "no-such-directory");

    await assert.rejects(
      testSandbox().run({
        image: TEST_IMAGE,
        ticket: TICKET,
        checkout: directory,
        spendCeiling: CEILING,
        mounts: [{ host: hostPath(missing), container: containerPath("/mnt/config") }],
      }),
      (error: unknown) =>
        error instanceof AgentNeverRan && error.message.includes(missing),
    );
    assert.deepEqual(await docker.calls(), [], "docker must not be asked to run");
  });

  it("refuses to start, naming the path, when a declared host path is a file or a directory this user cannot read", async (t) => {
    withCredential(t, "rw");
    const directory = await project();
    const docker = await recordingDocker(t, dockerAnswering(JSON.stringify({ result: "" })));
    const file = path.join(TEST_HOME, "a-file");
    await writeFile(file, "not a directory\n");
    const locked = await mkdtemp(path.join(tmpdir(), "mount-locked-"));
    await chmod(locked, 0o000);
    t.after(() => chmod(locked, 0o700));
    const hosts = [file, ...(process.getuid?.() === 0 ? [] : [locked])];

    for (const host of hosts) {
      await assert.rejects(
        testSandbox().run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          mounts: [{ host: hostPath(host), container: containerPath("/mnt/config") }],
        }),
        (error: unknown) =>
          error instanceof AgentNeverRan && error.message.includes(host),
      );
    }
    assert.deepEqual(await docker.calls(), [], "docker must not be asked to run");
  });

  it("mounts nothing beyond the clone, transcripts and discoveries for a project that declares no mounts", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    assert.equal(volumesOf(call).length, 3);
    // What a declared mount may not land on is what a run mounts itself.
    assert.deepEqual(
      volumesOf(call).map((volume) => volume.split(":")[1]).sort(),
      [...RESERVED_CONTAINER_PATHS].sort(),
    );
  });

  it("mounts a fresh, writable directory at the agent's discoveries location", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    assert.ok(mountsDiscoveries(call));
  });

  it("mounts the discoveries directory writable even for a read-only review", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.review({
          image: TEST_IMAGE,
          ticket: REVIEW_TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        }),
      "ro",
    );

    const [call] = await docker.calls();
    assert.ok(mountsDiscoveries(call));
    assert.ok(valueOf(call, "--volume")?.endsWith(":/repo:ro"));
    assert.ok(call?.includes("--json-schema"), "a review answers against the same schema as a run");
  });

  /**
   * Acceptance criterion 4 (#409): transcript files are owned by the
   * invoking user, not root. `--user` pins the whole container, not a mount
   * at a time, so a container pinned this way writes into the transcript
   * mount as that uid exactly as it does into the clone's — this pins the
   * two in the same invocation, so a change that stopped passing `--user`
   * alongside the transcript volume (or the reverse) would fail here even
   * though each flag's own test still passes on its own.
   */
  it("pins the same user on the container that mounts the transcript directory", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    assert.ok(call?.includes("--user"));
    assert.ok(mountsTranscripts(call));
  });

  /**
   * On the bridge network, runs' API connections went silent while staying
   * open (#262) or never answered at all, while the host's own CLI on the
   * same machine was fine. The host's network stack takes docker's NAT out
   * of the path. Dropped, nothing fails loudly: runs just stall again.
   */
  it("runs the container on the host's network", async (t) => {
    const { docker } = await runWithDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
      (sandbox, directory) =>
        sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
    );

    const [call] = await docker.calls();
    const network = call?.indexOf("--network") ?? -1;
    assert.notEqual(network, -1, "no --network: the run goes through docker's bridge NAT");
    assert.equal(call?.[network + 1], "host");
    assert.ok(
      network < (call?.indexOf("--print") ?? -1),
      "--network must reach docker, not the CLI",
    );
  });

  /**
   * One process filled the host's memory and swap and starved every other
   * run. Swap equal to the cap leaves a runaway nowhere to go but an OOM kill
   * inside its own container.
   */
  for (const kind of ["run", "review"] as const) {
    it(`caps a ${kind}'s container memory at 8g with no swap beyond it`, async (t) => {
      const { docker } = await runWithDocker<unknown>(
        t,
        dockerAnswering(JSON.stringify({ result: "" })),
        (sandbox, directory) =>
          kind === "run"
            ? sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING })
            : sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING }),
        kind === "run" ? "rw" : "ro",
      );

      const [call] = await docker.calls();
      const print = call?.indexOf("--print") ?? -1;
      for (const flag of ["--memory", "--memory-swap"]) {
        const at = call?.indexOf(flag) ?? -1;
        assert.notEqual(at, -1, `no ${flag}`);
        assert.equal(call?.[at + 1], "8g");
        assert.ok(at < print, `${flag} must reach docker, not the CLI`);
      }
    });
  }

  /**
   * Not every host reports a uid — `process.getuid` is absent on Windows. The
   * image's own non-root user is a workable answer there.
   */
  it("leaves the image's own user in place where the host exposes no uid", async (t) => {
    withCredential(t);
    const directory = await project();
    const docker = await recordingDocker(
      t,
      dockerAnswering(JSON.stringify({ result: "" })),
    );
    const { getuid, getgid } = process;
    delete process.getuid;
    delete process.getgid;
    t.after(() => {
      if (getuid) {
        process.getuid = getuid;
      }
      if (getgid) {
        process.getgid = getgid;
      }
    });

    await testSandbox().run({ image: TEST_IMAGE,
      ticket: TICKET,
      checkout: directory,
      spendCeiling: CEILING,
    });

    const [call] = await docker.calls();
    assert.ok(!call?.includes("--user"), "pinned a user the host never reported");
  });

  describe("reading what the agent CLI said", () => {
    it("weighs every token field by the provider's own price ratios", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: "implemented the thing",
            structured_output: { gaveUp: false },
            modelUsage: {
              "claude-sonnet-5": {
                inputTokens: 1,
                outputTokens: 2,
                cacheCreationInputTokens: 4,
                cacheReadInputTokens: 8,
              },
            },
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "finished");
      assert.equal(variant(result, "finished")?.output, "implemented the thing");
      // 1 input + 2*5 output + 4*1.25 cache-creation + 8*0.1 cache-read = 16.8
      assert.equal(result.tokensUsed, tokenCount(17));
    });

    it("counts the fields it was given and no others", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: "done",
            modelUsage: {
              "claude-sonnet-5": { inputTokens: 3, outputTokens: 4 },
            },
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      // 3 input + 4*5 output, with no cache fields to weigh
      assert.equal(result.tokensUsed, tokenCount(23));
    });

    it("sums every model's usage, so a run that delegated to a subagent is not undercounted", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: "done",
            modelUsage: {
              "claude-sonnet-5": { inputTokens: 10, outputTokens: 0 },
              "claude-haiku-4-5": { inputTokens: 5, outputTokens: 0 },
            },
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.tokensUsed, tokenCount(15));
    });

    it("keeps output it cannot parse, and charges nothing for it", async (t) => {
      const stdout = "claude: command not found";
      const { result } = await runWithDocker(
        t,
        dockerAnswering(stdout),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(variant(result, "finished")?.output, stdout);
      assert.equal(result.tokensUsed, tokenCount(0));
    });

    it("reads the final result event of a stream, whatever precedes it", async (t) => {
      const stdout = [
        JSON.stringify({ type: "system", subtype: "init" }),
        "not an event at all",
        JSON.stringify({ type: "assistant", message: { content: [] } }),
        JSON.stringify({
          type: "result",
          result: "Done.",
          structured_output: { gist: "Streamed.", gaveUp: false },
          modelUsage: { "claude-sonnet-5": { inputTokens: 7 } },
        }),
      ].join("\n");
      const { result } = await runWithDocker(
        t,
        dockerAnswering(stdout),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(variant(result, "finished")?.output, "Done.");
      assert.equal(variant(result, "finished")?.gist, ticketGist("Streamed."));
      assert.equal(result.tokensUsed, tokenCount(7));
    });

    it("reports a streamed run's progress to the request's callback, and yields the same result", async (t) => {
      const tool = (name: string) =>
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "..." }, { type: "tool_use", name }] },
        });
      const stdout = [
        JSON.stringify({ type: "system", subtype: "init" }),
        tool("Read"),
        "not an event at all",
        JSON.stringify({ type: "user", message: { content: [] } }),
        tool("Bash"),
        structuredStdout("Done."),
      ].join("\n");
      const reported: RunProgress[] = [];
      const { result } = await runWithDocker(
        t,
        dockerAnswering(stdout),
        (sandbox, directory) =>
          sandbox.run({
            image: TEST_IMAGE,
            ticket: TICKET,
            checkout: directory,
            spendCeiling: CEILING,
            onProgress: (progress) => reported.push(progress),
          }),
      );

      assert.equal(variant(result, "finished")?.output, "Done.");
      assert.deepEqual(
        reported.map((progress) => progress.toolCalls),
        [0, 1, 1, 1, 2, 2],
      );
      const last = reported.at(-1);
      assert.equal(last?.lastTool?.name, "Bash");
      assert.ok(last?.lastTool !== undefined && last.lastEventAt >= last.lastTool.at);
      assert.equal(reported[0]?.lastTool, undefined);
    });

    for (const [name, mount, ask] of [
      ["review", "ro", (sandbox: Sandbox, checkout: Checkout, onProgress: OnRunProgress) =>
        sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout, spendCeiling: CEILING, onProgress })],
      ["spec review", "ro", (sandbox: Sandbox, checkout: Checkout, onProgress: OnRunProgress) =>
        sandbox.specReview({ image: TEST_IMAGE, ticket: SPEC_REVIEW_TICKET, checkout, spendCeiling: CEILING, onProgress })],
      ["ux review", "ro", (sandbox: Sandbox, checkout: Checkout, onProgress: OnRunProgress) =>
        sandbox.uxReview({ image: TEST_IMAGE, ticket: UX_REVIEW_TICKET, checkout, spendCeiling: CEILING, onProgress })],
    ] as const) {
      it(`reports a streamed ${name}'s progress to the request's callback`, async (t) => {
        const stdout = streamedTool("Read");
        const reported: RunProgress[] = [];
        const { result } = await runWithDocker(t, dockerAnswering(stdout), (sandbox, directory) =>
          ask(sandbox, directory, (progress) => reported.push(progress)),
          mount,
        );

        // A spec or ux review's findings travel in the answer's `report`, which this run gave none of.
        assert.equal(variant(result, "finished")?.output, name === "review" ? "Done." : "");
        assertReportedTool(reported, "Read");
      });
    }

    for (const [name, ask] of [
      ["apply-review run", (sandbox: Sandbox, checkout: Checkout, onProgress: OnRunProgress) =>
        sandbox.applyReview({ image: TEST_IMAGE, ticket: APPLY_REVIEW_TICKET, checkout, spendCeiling: CEILING, onProgress })],
      ["rebase run", (sandbox: Sandbox, checkout: Checkout, onProgress: OnRunProgress) =>
        sandbox.rebase({ image: TEST_IMAGE, ticket: REBASE_TICKET, checkout, spendCeiling: CEILING, onProgress })],
    ] as const) {
      it(`reports a streamed ${name}'s progress to the request's callback`, async (t) => {
        const stdout = streamedTool("Bash");
        withCredential(t);
        const { directory } = await hostedProject();
        await recordingDocker(t, dockerAnswering(stdout));
        const reported: RunProgress[] = [];

        const result = await ask(testSandbox(undefined, headIsBranch), directory, (progress) =>
          reported.push(progress),
        );

        assert.equal(variant(result, "finished")?.output, "Done.");
        assertReportedTool(reported, "Bash");
      });
    }

    it("reads a result line longer than the stream tail", async (t) => {
      const result = JSON.stringify({
        type: "result",
        result: "z".repeat(STREAM_TAIL + 1000),
        usage: { input_tokens: 7, output_tokens: 5 },
      });
      const script = [`printf '%s\\n' ${shQuote(result)}`, "exit 0"].join("\n");
      const { result: outcome } = await runWithDocker(t, script, (sandbox, directory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        }),
      );

      assert.equal(Number(variant(outcome, "finished")?.tokensUsed), 32);
    });

    it("reports progress through a stream larger than the output limit", async (t) => {
      const result = JSON.stringify({ type: "result", result: "Done." });
      const script = [
        `yes ${shQuote("x".repeat(99))} | head -c 70000000`,
        `printf '%s\\n' ${shQuote(result)}`,
        "exit 0",
      ].join("\n");
      const reported: RunProgress[] = [];
      await runWithDocker(t, script, (sandbox, directory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          onProgress: (progress) => reported.push(progress),
        }),
      );

      // One report per line, the final `result` line included.
      assert.equal(reported.length, 70000000 / 100 + 1);
    });

    it("reads the result of a stream larger than the output limit", async (t) => {
      const result = JSON.stringify({
        type: "result",
        result: "Done.",
        usage: { input_tokens: 7, output_tokens: 5 },
        structured_output: { gaveUp: false },
      });
      const script = [
        `yes ${shQuote("x".repeat(99))} | head -c 70000000`,
        `printf '%s\n' ${shQuote(result)}`,
        "exit 0",
      ].join("\n");
      const { result: outcome } = await runWithDocker(t, script, (sandbox, directory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        }),
      );

      const finished = variant(outcome, "finished");
      assert.equal(finished?.output, "Done.");
      assert.equal(Number(finished?.tokensUsed), 32);
    });

    it("keeps only a bounded tail of an oversized stream with no result line", async (t) => {
      const script = [
        `yes ${shQuote("y".repeat(99))} | head -c 70000000`,
        "exit 0",
      ].join("\n");
      const { result } = await runWithDocker(t, script, (sandbox, directory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        }),
      );

      const output = variant(result, "finished")?.output ?? "";
      assert.ok(output.length > 0);
      // The tail, plus the notes and stderr `withDiagnostics` may add.
      assert.ok(output.length <= STREAM_TAIL + 1024);
    });

    it("counts an event split across two chunks once, as a tool call", async (t) => {
      const event = JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Read" }] },
      });
      const cut = Math.floor(event.length / 2);
      const script = [
        `printf '%s' ${shQuote(event.slice(0, cut))}`,
        "sleep 0.3",
        `printf '%s\\n' ${shQuote(event.slice(cut))}`,
        `printf '%s' ${shQuote(JSON.stringify({ type: "result", result: "Done." }))}`,
        "exit 0",
      ].join("\n");
      const reported: RunProgress[] = [];
      await runWithDocker(t, script, (sandbox, directory) =>
        sandbox.run({
          image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          onProgress: (progress) => reported.push(progress),
        }),
      );

      assert.deepEqual(
        reported.map((progress) => progress.toolCalls),
        [1, 1],
      );
      assert.equal(reported[0]?.lastTool?.name, "Read");
    });

    it("reads a provider failure and a spent budget off the result event of a stream", async (t) => {
      const init = JSON.stringify({ type: "system", subtype: "init" });
      const failed = await runWithDocker(
        t,
        dockerAnswering(`${init}\n${PROVIDER_FAILURE_STDOUT}`, "", 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );
      assert.equal(failed.result.kind, "provider-failed");
      assert.equal(variant(failed.result, "provider-failed")?.words, PROVIDER_FAILURE_JSON_RESULT);

      const spent = await runWithDocker(
        t,
        dockerAnswering(`${init}\n${BUDGET_EXHAUSTED_STDOUT}`, "", 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );
      assert.equal(spent.result.kind, "budget-exhausted");
    });

    it("goes on with the run when the progress callback throws", async (t) => {
      t.mock.method(console, "warn", () => undefined);
      const { result } = await runWithDocker(
        t,
        dockerAnswering(structuredStdout("Done.")),
        (sandbox, directory) =>
          sandbox.run({
            image: TEST_IMAGE,
            ticket: TICKET,
            checkout: directory,
            spendCeiling: CEILING,
            onProgress: () => {
              throw new Error("nope");
            },
          }),
      );

      assert.equal(variant(result, "finished")?.output, "Done.");
    });

    it("reports the raw text of a stream with no result event", async (t) => {
      const stdout = [
        JSON.stringify({ type: "system", subtype: "init" }),
        "{ cut off mid-ev",
      ].join("\n");
      const { result } = await runWithDocker(
        t,
        dockerAnswering(stdout),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(variant(result, "finished")?.output, stdout);
      assert.equal(result.tokensUsed, tokenCount(0));
    });

    it("keeps the raw envelope when it carries no result", async (t) => {
      const stdout = JSON.stringify({
        structured_output: { gaveUp: false },
        modelUsage: { "claude-sonnet-5": { inputTokens: 5 } },
      });
      const { result } = await runWithDocker(
        t,
        dockerAnswering(stdout),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(variant(result, "finished")?.output, stdout);
      assert.equal(result.tokensUsed, tokenCount(5));
    });

    it("charges nothing when the envelope reports no usage", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(JSON.stringify({ result: "done" })),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.tokensUsed, tokenCount(0));
    });

    it("weighs the envelope's own usage when it carries no modelUsage", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: "done",
            usage: {
              input_tokens: 1,
              output_tokens: 2,
              cache_creation_input_tokens: 4,
              cache_read_input_tokens: 8,
            },
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      // 1 input + 2*5 output + 4*1.25 cache-creation + 8*0.1 cache-read = 16.8
      assert.equal(result.tokensUsed, tokenCount(17));
    });

    /** A run that went wrong says so on stderr, and nowhere else. */
    it("keeps the diagnostics a failing run wrote to stderr", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({ result: "gave up" }),
          "Error: no such image\n",
          1,
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      const output = variant(result, "gave-up")?.output ?? "";
      assert.match(output, /gave up/);
      assert.match(output, /no such image/);
    });

    it("reports stderr alone when the run said nothing else", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering("", "docker: command not found\n"),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(
        variant(result, "finished")?.output,
        "docker: command not found\n",
      );
    });

    /**
     * The envelope a sandbox that grants the agent nothing actually sends
     * back, trimmed to the fields that matter. Note `is_error: false` and the
     * ordinary `result`: nothing outside `permission_denials` says the run
     * was refused, which is why a manager that reads only `result` reports it
     * as a morning where the agent simply found nothing to do.
     */
    it("says which tools the agent was refused", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            is_error: false,
            result: "It looks like the write permission was denied.",
            usage: { input_tokens: 6, output_tokens: 219 },
            permission_denials: [
              { tool_name: "Bash", tool_input: { command: "git commit -m x" } },
              { tool_name: "Write", tool_input: { file_path: "/repo/probe.txt" } },
            ],
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      const output = variant(result, "finished")?.output ?? "";
      assert.match(output, /refused these tools/);
      assert.match(output, /Bash/);
      assert.match(output, /Write/);
      // The agent's own words are kept as well: what it was refused explains
      // the run, but what it said is still what a developer reads first.
      assert.match(output, /write permission was denied/);
    });

    it("says it was the manager's own rule when a merge or a force-push was refused", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            is_error: false,
            result: "I could not push.",
            permission_denials: [
              { tool_name: "Bash", tool_input: { command: "gh pr merge 12 --squash" } },
              { tool_name: "Bash", tool_input: { command: "git push --force origin feature" } },
              { tool_name: "Bash", tool_input: { command: "git status" } },
            ],
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      const output = variant(result, "finished")?.output ?? "";
      assert.match(output, /refused command matches the manager's own rules: Bash\(gh pr merge\*\), Bash\(git push --force\*\)\./);
      assert.doesNotMatch(output, /git status/);
    });

    it("does not blame the manager when a refusal matches none of its rules", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            is_error: false,
            result: "x",
            permission_denials: [{ tool_name: "Bash", tool_input: { command: "git commit -m x" } }],
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.doesNotMatch(variant(result, "finished")?.output ?? "", /manager's own rules/);
    });

    it("names each refused tool once, however often it was refused", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: "denied",
            permission_denials: [
              { tool_name: "Bash" },
              { tool_name: "Bash" },
              { tool_name: "Bash" },
            ],
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      const denials = (variant(result, "finished")?.output ?? "").match(/Bash/g) ?? [];
      assert.equal(denials.length, 1);
    });

    /**
     * A run nobody refused anything reads exactly as it did before, so the
     * note stays a signal rather than a line on every hand-back comment.
     */
    it("says nothing about refusals when there were none", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: "done",
            structured_output: { gaveUp: false },
            permission_denials: [],
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(variant(result, "finished")?.output, "done");
    });

    /**
     * With `--json-schema` the envelope's `result` is the answer itself, so
     * a spec review's findings travel in the answer's `report` instead.
     */
    it("hands a spec review's report back as its output, not the envelope's result", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(structuredStdout('{"gaveUp":false}', { report: "Four drifts found." })),
        (sandbox, directory) =>
          sandbox.specReview({
            image: TEST_IMAGE,
            ticket: SPEC_REVIEW_TICKET,
            checkout: directory,
            spendCeiling: CEILING,
          }),
        "ro",
      );

      assert.equal(variant(result, "finished")?.output, "Four drifts found.");
    });

    it("hands a ux review's report back as its output, not the envelope's result", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(structuredStdout('{"gaveUp":false}', { report: "Two flows break." })),
        (sandbox, directory) =>
          sandbox.uxReview({
            image: TEST_IMAGE,
            ticket: UX_REVIEW_TICKET,
            checkout: directory,
            spendCeiling: CEILING,
          }),
        "ro",
      );

      assert.equal(variant(result, "finished")?.output, "Two flows break.");
    });

    it("hands a spec review that gave no report back with an empty output, whatever stderr adds", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(structuredStdout('{"gaveUp":false}'), "Do you trust this folder?"),
        (sandbox, directory) =>
          sandbox.specReview({
            image: TEST_IMAGE,
            ticket: SPEC_REVIEW_TICKET,
            checkout: directory,
            spendCeiling: CEILING,
          }),
        "ro",
      );

      assert.equal(variant(result, "finished")?.output, "");
    });

    it("hands a ux review that gave no report back with an empty output, whatever stderr adds", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(structuredStdout('{"gaveUp":false}'), "Do you trust this folder?"),
        (sandbox, directory) =>
          sandbox.uxReview({
            image: TEST_IMAGE,
            ticket: UX_REVIEW_TICKET,
            checkout: directory,
            spendCeiling: CEILING,
          }),
        "ro",
      );

      assert.equal(variant(result, "finished")?.output, "");
    });

    it("keeps the tools a spec review was refused beside its report", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: '{"gaveUp":false}',
            structured_output: { gaveUp: false, report: "Four drifts found." },
            permission_denials: [{ tool_name: "WebFetch", tool_input: {} }],
          }),
        ),
        (sandbox, directory) =>
          sandbox.specReview({
            image: TEST_IMAGE,
            ticket: SPEC_REVIEW_TICKET,
            checkout: directory,
            spendCeiling: CEILING,
          }),
        "ro",
      );

      assert.equal(
        variant(result, "finished")?.output,
        "Four drifts found.\nThe agent was refused these tools and could not use them: WebFetch.",
      );
    });

    /**
     * Stderr and the denied-tools note are appended after the agent's own
     * text, so a gist that reads correctly off the raw result must not be lost
     * once those are appended to the output a caller sees.
     */
    it("carries the gist and nits off structured_output, whatever is appended to the output", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            ...JSON.parse(
              structuredStdout("Implemented the thing.", {
                gist: "Add retries to the flaky upload step.",
                nits: "- one nit",
              }),
            ),
            permission_denials: [{ tool_name: "Bash" }],
          }),
          "npm warn deprecated foo@1.0.0\n",
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      const finished = variant(result, "finished");
      assert.equal(finished?.gist, "Add retries to the flaky upload step.");
      assert.equal(finished?.nits, "- one nit");
      assert.match(finished?.output ?? "", /npm warn deprecated/);
      assert.match(finished?.output ?? "", /refused these tools/);
      assert.doesNotMatch(finished?.output ?? "", /without structured output/);
    });

    it("carries the announcement off structured_output, and drops one of three lines", async (t) => {
      const given = await runWithDocker(
        t,
        dockerAnswering(structuredStdout("done", { announcement: "The board now shows what landed." })),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );
      assert.equal(variant(given.result, "finished")?.announcement, "The board now shows what landed.");

      const dropped = await runWithDocker(
        t,
        dockerAnswering(structuredStdout("done", { announcement: "One.\nTwo.\nThree." })),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );
      assert.equal(variant(dropped.result, "finished")?.announcement, undefined);
    });

    it("drops a gist that is empty or spans lines, and nits with stray padding", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          structuredStdout("done", { gist: "One.\nTwo.", nits: "  - padded  " }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(variant(result, "finished")?.gist, undefined);
      assert.equal(variant(result, "finished")?.nits, undefined);
    });

    it("reads a run that gave up off structured_output, with the agent's reason", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          structuredStdout("could not finish", { gaveUp: true, reason: "the tests stay red" }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "gave-up");
      assert.equal(variant(result, "gave-up")?.reason, "the tests stay red");
    });

    it("reports the raw result, no gist and an unstructured note when the envelope has no structured_output", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: `Implemented the thing.\nTICKET GIST: Add retries.`,
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      const finished = variant(result, "finished");
      assert.equal(finished?.gist, undefined);
      assert.match(finished?.output ?? "", /^Implemented the thing\.\nTICKET GIST: Add retries\./);
      assert.match(finished?.output ?? "", /answered without structured output/);
    });

    it("carries the moved head an apply-review run reports in its structured_output, wherever the prose puts it", async (t) => {
      withCredential(t);
      const { directory } = await hostedProject();
      await recordingDocker(
        t,
        dockerAnswering(
          structuredStdout(`Push rejected, branch is now at \`${MOVED_HEAD}\`, sorry.`, {
            gaveUp: true,
            reason: "push rejected",
            branchMoved: MOVED_HEAD,
          }),
        ),
      );

      const result = await applyReviewOn(testSandbox(undefined, headIsBranch), directory);

      assert.equal(variant(result, "gave-up")?.movedHead, commitSha(MOVED_HEAD));
    });

    it("reads a limit refusal out of the CLI's JSON envelope", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            type: "result",
            subtype: "success",
            is_error: true,
            result: LIMIT_REFUSAL,
            usage: { input_tokens: 0, output_tokens: 0 },
          }),
          "",
          1,
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(variant(result, "limit-refused")?.words, LIMIT_REFUSAL);
    });

    it("reads a limit refusal the CLI printed as plain text rather than an envelope", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(`${LIMIT_REFUSAL}\n`, "", 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(variant(result, "limit-refused")?.words, LIMIT_REFUSAL);
    });

    it("reads a provider failure off the JSON envelope's own is_error and terminal_reason", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(PROVIDER_FAILURE_STDOUT, "", 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "provider-failed");
      assert.equal(
        variant(result, "provider-failed")?.words,
        PROVIDER_FAILURE_JSON_RESULT,
      );
    });

    it("reads a provider failure off prose with no JSON envelope to parse", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(PROVIDER_FAILURE_PROSE, "", 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "provider-failed");
      assert.equal(
        variant(result, "provider-failed")?.words,
        PROVIDER_FAILURE_PROSE,
      );
    });

    it("reads a spend-ceiling ending off the JSON envelope's own is_error and subtype", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(BUDGET_EXHAUSTED_STDOUT, "", 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "budget-exhausted");
      assert.equal(
        variant(result, "budget-exhausted")?.words,
        BUDGET_EXHAUSTED_JSON_RESULT,
      );
      // 12,345 input + 18,500*5 output + 30,210*1.25 cache-creation +
      // 610,000*0.1 cache-read = 203,607.5
      assert.equal(result.tokensUsed, tokenCount(203_608));
    });

    it("reads no spend-ceiling ending from the provider-failure fixture's own subtype", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(PROVIDER_FAILURE_STDOUT, "", 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "provider-failed");
    });

    for (const status of [529, 500]) {
      it(`reads api_error_status ${status} as a provider failure`, async (t) => {
        const { result } = await runWithDocker(
          t,
          dockerAnswering(providerFailureStdoutWithStatus(status), "", 1),
          (sandbox, directory) =>
            sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
        );

        assert.equal(result.kind, "provider-failed");
      });
    }

    it("reads api_error_status 401 as an agent that gave up, not a provider failure", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(providerFailureStdoutWithStatus(401), "", 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "gave-up");
    });

    it("reads no provider failure from the model-refusal fixture's own api_error_status", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(MODEL_REFUSAL_STDOUT, MODEL_REFUSAL_STDERR, 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "gave-up");
    });

    it("reads no provider failure when is_error is false", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            is_error: false,
            terminal_reason: "api_error",
            api_error_status: null,
            result: "not actually a failure",
          }),
          "",
          1,
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "gave-up");
    });

    it("reports a model refusal apart from an agent that gave up", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(MODEL_REFUSAL_STDOUT, MODEL_REFUSAL_STDERR, 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE,
            ticket: TICKET,
            checkout: directory,
            spendCeiling: CEILING,
            model: modelName("this-model-does-not-exist-xyz"),
          }),
      );

      assert.equal(result.kind, "model-refused");
      assert.deepEqual(variant(result, "model-refused")?.refusal, {
        model: modelName("this-model-does-not-exist-xyz"),
        words: MODEL_REFUSAL_WORDS,
      });
    });

    /**
     * A refusal's words are the envelope's `result` when there is one to
     * quote, or the stderr tag itself when there isn't — the realistic case,
     * since a CLI that refused the model often never gets as far as printing
     * an envelope at all.
     */
    it("falls back to the stderr tag when a model refusal printed no envelope to quote", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering("", MODEL_REFUSAL_STDERR, 1),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE,
            ticket: TICKET,
            checkout: directory,
            spendCeiling: CEILING,
            model: modelName("this-model-does-not-exist-xyz"),
          }),
      );

      assert.equal(result.kind, "model-refused");
      assert.deepEqual(variant(result, "model-refused")?.refusal, {
        model: modelName("this-model-does-not-exist-xyz"),
        words: MODEL_REFUSAL_STDERR.trim(),
      });
    });

    it("does not mistake a finished agent that quotes the model refusal tag for one refused", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: `Matched the CLI's line:\n${MODEL_REFUSAL_STDERR}`,
          }),
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE,
            ticket: TICKET,
            checkout: directory,
            spendCeiling: CEILING,
            model: modelName("opus"),
          }),
      );

      assert.equal(result.kind, "finished");
    });

    it("does not mistake an agent that gave up quoting the model refusal tag for one refused", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(
          JSON.stringify({
            result: `The tests would not go green on:\n${MODEL_REFUSAL_STDERR}`,
          }),
          "",
          1,
        ),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE,
            ticket: TICKET,
            checkout: directory,
            spendCeiling: CEILING,
            model: modelName("opus"),
          }),
      );

      assert.equal(result.kind, "gave-up");
    });

    it("reports a model refusal on a review the same way, naming the model and the CLI's words", async (t) => {
      const { result } = await runWithDocker(
        t,
        dockerAnswering(MODEL_REFUSAL_STDOUT, MODEL_REFUSAL_STDERR, 1),
        (sandbox, directory) =>
          sandbox.review({ image: TEST_IMAGE,
            ticket: REVIEW_TICKET,
            checkout: directory,
            spendCeiling: CEILING,
            model: modelName("this-model-does-not-exist-xyz"),
          }),
        "ro",
      );

      assert.equal(result.kind, "model-refused");
      assert.deepEqual(variant(result, "model-refused")?.refusal, {
        model: modelName("this-model-does-not-exist-xyz"),
        words: MODEL_REFUSAL_WORDS,
      });
    });
  });

  /**
   * What a caller is told when the agent command itself exited non-zero. The
   * reason reaches a hand-back comment, which quotes it again, so it has to
   * carry the exit code and enough of stderr to explain the run without
   * carrying the command line — whose argument list is the agent's whole
   * prompt.
   */
  describe("when the agent command exited non-zero", () => {
    /** The reason a run that failed with `stderr` and `code` comes back with. */
    async function reasonFor(
      t: TestContext,
      { stderr = "", code = 1 }: { stderr?: string; code?: number } = {},
    ): Promise<string> {
      const { result } = await runWithDocker(
        t,
        dockerAnswering("", stderr, code),
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.equal(result.kind, "gave-up");
      return variant(result, "gave-up")?.reason ?? "";
    }

    it("reports the exit code", async (t) => {
      assert.match(await reasonFor(t, { stderr: "tests failed" }), /\bcode 1\b/);
    });

    it("reports the tail of stderr", async (t) => {
      assert.match(await reasonFor(t, { stderr: "tests failed" }), /tests failed/);
    });

    it("bounds the stderr it reports well under what a hand-back comment quotes again, keeping the exit code and the tail (not the head) of stderr", async (t) => {
      const reason = await reasonFor(t, {
        stderr: `${"x".repeat(10_000)}last line`,
      });

      assert.ok(reason.length < REASON_QUOTED);
      assert.match(reason, /\bcode 1\b/);
      assert.match(reason, /last line$/);
    });

    it("never reports the command line or the prompt it ran", async (t) => {
      const reason = await reasonFor(t, { stderr: "tests failed" });

      assert.doesNotMatch(reason, /docker run/);
      assert.doesNotMatch(reason, new RegExp(TICKET.title));
    });

    it("still says it failed and gives the exit code when there is no stderr", async (t) => {
      assert.match(await reasonFor(t), /\bcode 1\b/);
    });

    it("names the signal that killed a container with no exit code of its own", async (t) => {
      const { result } = await runWithDocker(
        t,
        "kill -KILL $$",
        (sandbox, directory) =>
          sandbox.run({ image: TEST_IMAGE, ticket: TICKET, checkout: directory, spendCeiling: CEILING }),
      );

      assert.match(variant(result, "gave-up")?.reason ?? "", /killed by SIGKILL/);
    });
  });

  /**
   * `dockerNeverRan`'s own guard against a non-object error, or one with no
   * `code` at all, is not exercised here: `execFile` always rejects with a
   * coded `Error`, so nothing reaching this adapter through the port can
   * produce one. Testing it directly was exactly the coupling to
   * `dockerNeverRan` this ticket removes.
   */
  describe("when docker itself could not run the agent", () => {
    /** Where `name` resolves on the current `PATH`, to clone onto a restricted one. */
    async function resolveOnPath(name: string): Promise<string> {
      for (const dir of (process.env["PATH"] ?? "").split(path.delimiter)) {
        const candidate = path.join(dir, name);
        if (await stat(candidate).then(
          () => true,
          () => false,
        )) {
          return candidate;
        }
      }
      throw new Error(`${name} not found on PATH`);
    }

    it("rejects on docker's own exit codes: the daemon or image (125), or the entrypoint (126, 127)", async (t) => {
      withCredential(t);
      for (const code of [125, 126, 127]) {
        const directory = await project();
        await recordingDocker(t, dockerAnswering("", "", code));

        await assert.rejects(
          testSandbox().run({ image: TEST_IMAGE,
            ticket: TICKET,
            checkout: directory,
            spendCeiling: CEILING,
          }),
          (error: Error) =>
            error instanceof AgentNeverRan &&
            /docker could not start the agent/.test(error.message),
          `exit ${code}`,
        );
      }
    });

    it("rejects when docker is not installed", async (t) => {
      withCredential(t);
      const directory = await project();
      const bin = await mkdtemp(path.join(tmpdir(), "no-docker-"));
      await symlink(await resolveOnPath("git"), path.join(bin, "git"));
      const path_ = process.env["PATH"];
      process.env["PATH"] = bin;
      t.after(() => {
        process.env["PATH"] = path_;
      });

      await assert.rejects(
        testSandbox().run({ image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        }),
        (error: Error) =>
          error instanceof AgentNeverRan &&
          /docker could not start the agent/.test(error.message),
      );
    });

    it("leaves every other exit to the agent, killed containers included", async (t) => {
      withCredential(t);
      for (const code of [1, 2, 137]) {
        const directory = await project();
        await recordingDocker(t, dockerAnswering("", "", code));

        const result = await testSandbox().run({ image: TEST_IMAGE,
          ticket: TICKET,
          checkout: directory,
          spendCeiling: CEILING,
        });

        assert.equal(result.kind, "gave-up", `exit ${code}`);
      }
    });
  });
});

describe("dockerNeverRanMessage", () => {
  /** What `execFile` rejects with when docker itself exits `code`. */
  function dockerRejection(code: number | string, stderr = ""): Error {
    return Object.assign(
      new Error(
        `Command failed: docker run --rm ... --print the-agent's-whole-prompt-goes-here ...\n${stderr}`,
      ),
      { code, stdout: "", stderr },
    );
  }

  it("reports the exit code and the tail of stderr, never the command line or the prompt", () => {
    const message = dockerNeverRanMessage(
      dockerRejection(125, "no such image"),
    );

    assert.match(message, /\bcode 125\b/);
    assert.match(message, /no such image/);
    assert.doesNotMatch(message, /docker run/);
    assert.doesNotMatch(message, /whole-prompt/);
  });
});

describe("pruneOldTranscripts", () => {
  const NOW = new Date();
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** Backdates `directory`'s modification time by `offsetMs` from `NOW`. */
  async function age(directory: string, offsetMs: number): Promise<void> {
    const then = new Date(NOW.getTime() - offsetMs);
    await utimes(directory, then, then);
  }

  it("removes a transcript directory last modified more than the retention period ago", async () => {
    const home = await tempHome("prune-old");
    const old = path.join(home, TRANSCRIPTS_DIRECTORY, "run-old");
    await mkdir(old, { recursive: true });
    await age(old, TRANSCRIPT_RETENTION + DAY_MS);

    await pruneOldTranscripts(NOW, home);

    assert.equal(await exists(old), false);
  });

  it("keeps a transcript directory modified within the retention period", async () => {
    const home = await tempHome("prune-old");
    const fresh = path.join(home, TRANSCRIPTS_DIRECTORY, "run-fresh");
    await mkdir(fresh, { recursive: true });
    await age(fresh, TRANSCRIPT_RETENTION - DAY_MS);

    await pruneOldTranscripts(NOW, home);

    assert.equal(await exists(fresh), true);
  });

  it("never touches a directory a run still in progress writes into, since a live run's directory was made this invocation", async () => {
    const home = await tempHome("prune-old");
    const inProgress = path.join(home, TRANSCRIPTS_DIRECTORY, "run-inprogress");
    await mkdir(inProgress, { recursive: true });
    // The agent CLI writes one level down, into a directory named for the
    // container's working directory — see `findTranscript` — never directly
    // into the attempt directory `pruneOldTranscripts` stats. Left at its
    // freshly-made mtime, the way any directory a live run is using would be.
    await mkdir(path.join(inProgress, "-repo"), { recursive: true });
    await writeFile(path.join(inProgress, "-repo", "session.jsonl"), "{}");

    await pruneOldTranscripts(NOW, home);

    assert.equal(await exists(inProgress), true);
  });

  it("warns and carries on when a directory cannot be removed, rather than failing the invocation", async (t) => {
    const home = await tempHome("prune-old");
    const transcriptsRoot = path.join(home, TRANSCRIPTS_DIRECTORY);
    const stuck = path.join(transcriptsRoot, "run-stuck");
    await mkdir(stuck, { recursive: true });
    await age(stuck, TRANSCRIPT_RETENTION + DAY_MS);
    // Removing an entry needs write permission on its parent, not on itself.
    await chmod(transcriptsRoot, 0o555);
    t.after(() => chmod(transcriptsRoot, 0o755));
    const warnings: string[] = [];
    t.mock.method(console, "warn", (line: string) => {
      warnings.push(line);
    });

    await assert.doesNotReject(pruneOldTranscripts(NOW, home));

    assert.equal(await exists(stuck), true);
    assert.ok(warnings.some((line) => line.includes(stuck)));
  });

  it("does nothing when transcripts/ does not exist yet", async () => {
    const home = await tempHome("prune-old");

    await assert.doesNotReject(pruneOldTranscripts(NOW, home));
  });

  it("warns, rather than silently pruning nothing, when transcripts/ exists but cannot be read", async (t) => {
    const home = await tempHome("prune-old");
    const transcriptsRoot = path.join(home, TRANSCRIPTS_DIRECTORY);
    await mkdir(transcriptsRoot, { recursive: true });
    await chmod(transcriptsRoot, 0o000);
    t.after(() => chmod(transcriptsRoot, 0o755));
    const warnings: string[] = [];
    t.mock.method(console, "warn", (line: string) => {
      warnings.push(line);
    });

    await assert.doesNotReject(pruneOldTranscripts(NOW, home));

    assert.ok(warnings.some((line) => line.includes(transcriptsRoot)));
  });
});

describe("pruneOldDiscoveries", () => {
  const NOW = new Date();
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** Backdates `directory`'s modification time by `offsetMs` from `NOW`. */
  async function age(directory: string, offsetMs: number): Promise<void> {
    const then = new Date(NOW.getTime() - offsetMs);
    await utimes(directory, then, then);
  }

  it("removes a discoveries directory last modified more than the retention period ago, leaked by a manager killed mid-run", async () => {
    const home = await tempHome("prune-old");
    const leaked = path.join(home, DISCOVERIES_DIRECTORY, "run-old");
    await mkdir(leaked, { recursive: true });
    await age(leaked, TRANSCRIPT_RETENTION + DAY_MS);

    await pruneOldDiscoveries(NOW, home);

    assert.equal(await exists(leaked), false);
  });

  it("keeps a discoveries directory modified within the retention period", async () => {
    const home = await tempHome("prune-old");
    const fresh = path.join(home, DISCOVERIES_DIRECTORY, "run-fresh");
    await mkdir(fresh, { recursive: true });
    await age(fresh, TRANSCRIPT_RETENTION - DAY_MS);

    await pruneOldDiscoveries(NOW, home);

    assert.equal(await exists(fresh), true);
  });

  it("does nothing when discoveries/ does not exist yet", async () => {
    const home = await tempHome("prune-old");

    await assert.doesNotReject(pruneOldDiscoveries(NOW, home));
  });
});

describe("containerSandbox's prompts for the issues already discovered", () => {
  const discovered = [
    { number: issueNumber(165), title: "Add the missing email check" },
    { number: issueNumber(170), title: "Validate emails" },
  ];

  const kinds: {
    name: string;
    hosted: boolean;
    ask: (sandbox: Sandbox, directory: Checkout) => Promise<unknown>;
  }[] = [
    {
      name: "review",
      hosted: false,
      ask: (sandbox, directory) =>
        sandbox.review({ image: TEST_IMAGE, ticket: REVIEW_TICKET, checkout: directory, spendCeiling: CEILING, discovered }),
    },
    {
      name: "spec review",
      hosted: false,
      ask: (sandbox, directory) =>
        sandbox.specReview({ image: TEST_IMAGE,
          ticket: SPEC_REVIEW_TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          discovered,
        }),
    },
    {
      name: "apply-review",
      hosted: true,
      ask: (sandbox, directory) =>
        sandbox.applyReview({ image: TEST_IMAGE,
          ticket: APPLY_REVIEW_TICKET,
          checkout: directory,
          spendCeiling: CEILING,
          discovered,
        }),
    },
    {
      name: "rebase",
      hosted: true,
      ask: (sandbox, directory) =>
        sandbox.rebase({ image: TEST_IMAGE, ticket: REBASE_TICKET, checkout: directory, spendCeiling: CEILING, discovered }),
    },
  ];

  for (const { name, hosted, ask } of kinds) {
    it(`lists them in a ${name} run's prompt, and says not to file a suggestion one covers`, async () => {
      const directory = hosted ? (await hostedProject()).directory : await project();
      let asked = "";
      const sandbox = testSandbox(async ({ prompt }) => {
        asked = prompt;
        return { output: "", tokensUsed: tokenCount(0) };
      }, headIsBranch);

      await ask(sandbox, directory);

      assertDiscoveryInstructions(asked);
      assert.match(asked, /#165 <ticket-content label="title">Add the missing email check<\/ticket-content>; #170 <ticket-content label="title">Validate emails<\/ticket-content>\./);
      assert.match(asked, /Do not file a suggestion one of them already covers/);
    });
  }
});

describe("containerSandbox's project image", () => {
  const PROJECT_IMAGE = imageTag("side-projects-sandbox:nadav-alon-pilot");

  /** The seven kinds, each as a call that needs only a checkout. */
  const KINDS: [string, (sandbox: Sandbox, directory: Checkout, image: ImageTag) => Promise<unknown>][] = [
    ["run", (sandbox, checkout, image) => sandbox.run({ ticket: TICKET, checkout, spendCeiling: CEILING, image })],
    ["review", (sandbox, checkout, image) => sandbox.review({ ticket: REVIEW_TICKET, checkout, spendCeiling: CEILING, image })],
    ["spec-review", (sandbox, checkout, image) => sandbox.specReview({ ticket: SPEC_REVIEW_TICKET, checkout, spendCeiling: CEILING, image })],
    ["ux-review", (sandbox, checkout, image) => sandbox.uxReview({ ticket: UX_REVIEW_TICKET, checkout, spendCeiling: CEILING, image })],
    ["design-review", (sandbox, checkout, image) => sandbox.designReview({ ticket: DESIGN_REVIEW_TICKET, checkout, spendCeiling: CEILING, image })],
    ["apply-review", applyReviewOn],
    ["rebase", rebaseOn],
  ];

  for (const [kind, call] of KINDS) {
    it(`starts a ${kind} in the image prepare returned, without resolving again`, async () => {
      const { directory } = await hostedProject();
      const started: string[] = [];
      let asked = 0;
      const sandbox = containerSandbox(
        async ({ image }) => {
          started.push(image);
          return { output: "", tokensUsed: tokenCount(0) };
        },
        headIsBranch,
        TEST_HOME,
        undefined,
        async () => {
          asked += 1;
          return asked === 1 ? PROJECT_IMAGE : imageTag("side-projects-sandbox:changed");
        },
      );

      const prepared = await sandbox.prepare(directory);
      await call(sandbox, directory, prepared);

      assert.equal(prepared, PROJECT_IMAGE);
      assert.equal(asked, 1);
      assert.deepEqual(started, [PROJECT_IMAGE]);
    });

  }

  describe("prepare", () => {
    it("resolves the project's image without starting a container", async () => {
      const { directory } = await hostedProject();
      const asked: Checkout[] = [];
      let started = false;
      const sandbox = containerSandbox(
        async () => {
          started = true;
          return { output: "", tokensUsed: tokenCount(0) };
        },
        headIsBranch,
        TEST_HOME,
        undefined,
        async (project) => {
          asked.push(project);
          return PROJECT_IMAGE;
        },
      );

      await sandbox.prepare(directory);

      assert.deepEqual(asked, [directory]);
      assert.equal(started, false);
    });

    it("rejects, and starts nothing, when the image cannot be built", async () => {
      const { directory } = await hostedProject();
      let started = false;
      const sandbox = containerSandbox(
        async () => {
          started = true;
          return { output: "", tokensUsed: tokenCount(0) };
        },
        headIsBranch,
        TEST_HOME,
        undefined,
        async () => {
          throw new Error("the sandbox image for nadav-alon/pilot could not be built: apt exploded");
        },
      );

      await assert.rejects(sandbox.prepare(directory), /nadav-alon\/pilot.*apt exploded/);
      assert.equal(started, false);
    });
  });
});
