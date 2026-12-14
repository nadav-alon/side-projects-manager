import { execFile } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import type {
  ApplyReviewAnswers,
  ApplyReviewComment,
  ApplyReviewThread,
  Branch,
  Checkout,
  CommitSha,
  ChecksStatus,
  CheckRunUrl,
  FailingCheck,
  FailingWorkflow,
  ClosingIssue,
  ClosingPullRequest,
  CommitComparison,
  ComparedFile,
  DraftPullRequestOpening,
  IssueNumber,
  MergeStatus,
  Milliseconds,
  Announcement,
  Nits,
  OpenPullRequest,
  Proposal,
  PullRequestFile,
  PullRequestLabel,
  PullRequestState,
  PullRequestUrl,
  RepoHost,
  RepoSlug,
  ReviewFinding,
  ReleaseTag,
  Ticket,
  Login,
  MergeTrailer,
  TicketGist,
  Visibility,
} from "../ports/index.ts";
import {
  ANNOUNCEMENT_MARKER,
  GHOST_LOGIN,
  login,
  COMPARE_FILE_LIMIT,
  branch,
  checkout,
  commitSha,
  CLOSING_PULL_REQUEST_LIMIT,
  closedTicketIn,
  isBranch,
  isCheckRunUrl,
  isIssueNumber,
  isMarkedReply,
  isPullRequestLabel,
  isPullRequestUrl,
  isReleaseTag,
  isRepoSlug,
  NEEDS_REBASE_LABEL,
  NIT_SECTION_HEADING,
  OPEN_PULL_REQUEST_LIMIT,
  pullRequestUrl,
  repoSlug,
  resolveNeedsRebase,
  summarizeApplyReviewThreads,
} from "../ports/index.ts";
import type { ProjectLabel } from "../project-labels.ts";
import { errorMessage } from "../error-message.ts";
import { withCheckoutLock } from "./checkout-lock.ts";
import { remoteDefaultBranch } from "./default-branch.ts";
import { expectField } from "./expect-field.ts";
import { MANAGED_LOCATION } from "./manager-home.ts";

const run = promisify(execFile);

/**
 * GitHub through `gh`, and the checkout through `git`, exactly as the harness
 * inside the sandbox reaches them (docs/agents/issue-tracker.md).
 *
 * Clones land under `location` at `owner/repo`, the same shape the project is
 * named by everywhere else. Derivable rather than remembered, which is what
 * makes a missing clone self-healing, and owner-qualified so that two people's
 * repos of the same name are two directories rather than one.
 *
 * `rebaseRetryWait` is {@link resolveNeedsRebase}'s wait between retries,
 * threaded through for tests that need `needsRebase` to run without a real
 * delay; production callers leave it at the real one.
 */
export function githubRepoHost(
  location: string = MANAGED_LOCATION,
  rebaseRetryWait?: (delay: Milliseconds) => Promise<void>,
): RepoHost {
  return {
    async exists(repo: RepoSlug): Promise<boolean> {
      try {
        await run("gh", ["repo", "view", repo, "--json", "name"]);
        return true;
      } catch (error) {
        if (isUnresolvable(error)) {
          return false;
        }
        throw error;
      }
    },

    async hasNpmScript(repo: RepoSlug, script: string): Promise<boolean> {
      let stdout: string;
      try {
        ({ stdout } = await run("gh", [
          "api",
          "-H",
          "Accept: application/vnd.github.raw+json",
          `repos/${repo}/contents/package.json`,
        ]));
      } catch (error) {
        if (isUnresolvable(error)) {
          return false;
        }
        throw error;
      }
      const scripts: unknown = objectAt(
        jsonIn(stdout, `package.json of ${repo}`),
        `package.json of ${repo}`,
      ).scripts;
      return (
        typeof scripts === "object" && scripts !== null && Object.hasOwn(scripts, script)
      );
    },

    async visibilityOf(repo: RepoSlug): Promise<Visibility> {
      const { stdout } = await run("gh", ["api", `repos/${repo}`, "--jq", ".private"]);
      return stdout.trim() === "false" ? "public" : "private";
    },

    async create(
      repo: RepoSlug,
      description: string,
      visibility: Visibility,
    ): Promise<void> {
      const options = description === "" ? [] : ["--description", description];
      await run("gh", ["repo", "create", repo, `--${visibility}`, ...options]);
    },

    async ensureLabel(repo: RepoSlug, label: ProjectLabel): Promise<void> {
      await createLabelUnlessPresent(repo, label.name, label.description);
    },

    async enablePages(repo: RepoSlug): Promise<void> {
      try {
        await run("gh", [
          "api",
          "-X",
          "POST",
          `repos/${repo}/pages`,
          "-f",
          "build_type=workflow",
        ]);
      } catch (error) {
        if (!isPagesAlreadyEnabled(error)) {
          throw error;
        }
      }
    },

    async readLatestRelease(repo: RepoSlug): Promise<ReleaseTag | undefined> {
      return undefinedIfNotFound(async () => {
        const { stdout } = await run("gh", ["api", `repos/${repo}/releases/latest`, "--jq", ".tag_name"]);
        const tag = stdout.trim();
        return isReleaseTag(tag) ? tag : undefined;
      });
    },

    async readFile(repo: RepoSlug, filePath: string): Promise<string | undefined> {
      return undefinedIfNotFound(async () => {
        const { stdout } = await run("gh", [
          "api",
          "-H",
          "Accept: application/vnd.github.raw+json",
          `repos/${repo}/contents/${filePath}`,
        ]);
        return stdout;
      });
    },

    async readFileAt(repo: RepoSlug, filePath: string, commit: CommitSha): Promise<string | undefined> {
      return undefinedIfNotFound(async () => {
        const { stdout } = await run("gh", [
          "api",
          "-H",
          "Accept: application/vnd.github.raw+json",
          `repos/${repo}/contents/${filePath}?ref=${commit}`,
        ]);
        return stdout;
      });
    },

    async clone(repo: RepoSlug): Promise<Checkout> {
      const directory = checkout(path.join(location, repo));
      await mkdir(path.dirname(directory), { recursive: true });

      // Every step from here reads or writes the checkout, which the sandbox
      // may be branching from or fetching into for another run of this
      // project.
      return withCheckoutLock(directory, async () => {
        const origin = await originOf(directory);
        if (origin === undefined) {
          await run("gh", ["repo", "clone", repo, directory]);
          return directory;
        }

        // A checkout already there is reused, but only once it has proved it
        // is this project. Scaffolding into somebody else's clone would push
        // the harness to their remote and register this project against a
        // codebase that is not it.
        if (!isCloneOf(origin, repo)) {
          throw new Error(
            `${directory} is a checkout of ${origin}, not of ${repo}. Move it aside, or clone ${repo} somewhere else yourself.`,
          );
        }
        await catchUp(directory);
        return directory;
      });
    },

    // `hasChanges` is `git status --porcelain -- <paths>`, which is where the
    // port's "staged, unstaged or untracked" guarantee comes from — except a
    // gitignored untracked file, which `status` never reports.
    async hasUncommittedChanges(
      directory: Checkout,
      paths: readonly string[],
    ): Promise<boolean> {
      return hasChanges(directory, paths);
    },

    async commitAndPush(
      directory: Checkout,
      message: string,
      paths: string[],
    ): Promise<void> {
      if (paths.length === 0) {
        return;
      }

      // Asked before anything is committed: a detached HEAD can be committed
      // to and then not pushed, which would leave the scaffold stranded in a
      // checkout with nowhere to go.
      const branch = await currentBranch(directory);
      if (branch === undefined) {
        throw new Error(
          `${directory} is not on a branch, so the harness has nowhere to land. Check out a branch and run this again.`,
        );
      }

      await run("git", ["-C", directory, "add", "--", ...paths]);

      // Nothing staged means the checkout already had these files as they
      // stand, which is what re-scaffolding an up-to-date project looks like.
      const { stdout } = await run("git", [
        "-C",
        directory,
        "diff",
        "--cached",
        "--name-only",
        "--",
        ...paths,
      ]);
      if (stdout.trim() === "") {
        return;
      }

      // `--only`: a checkout that already existed may have the developer's own
      // staged work in it, and this commit is not the place for it.
      await run("git", [
        "-C",
        directory,
        "commit",
        "--only",
        "--message",
        message,
        "--",
        ...paths,
      ]);

      // Upstream is set only when the branch has none, which is the case for a
      // repo created moments ago. A branch of the developer's that already
      // tracks something keeps tracking it.
      const upstream = (await hasUpstream(directory)) ? [] : ["--set-upstream"];
      await run("git", ["-C", directory, "push", ...upstream, "origin", branch]);

      // A clone of an empty remote records no origin/HEAD, and this push does
      // not add one; the first run resolves the default branch from it.
      await recordRemoteHead(directory);
    },

    async commitAndPropose(
      directory: Checkout,
      message: string,
      body: string,
      paths: string[],
      branch: Branch,
    ): Promise<Proposal> {
      if (paths.length === 0 || !(await hasChanges(directory, paths))) {
        return { kind: "unchanged" };
      }

      // Where to put the developer back. Asked before anything moves, because
      // afterwards the checkout is on the branch this command made.
      const found = await currentBranch(directory);

      await switchTo(directory, branch);
      try {
        // Staged first, because a path git has never seen cannot be named to
        // `commit --only`.
        await run("git", ["-C", directory, "add", "--", ...paths]);

        // `--only`: the checkout is the developer's, and work they had in
        // progress there is not this command's to commit.
        await run("git", [
          "-C",
          directory,
          "commit",
          "--only",
          "--message",
          message,
          "--",
          ...paths,
        ]);
        // The lease is held against the remote-tracking ref, which nothing else
        // refreshes, so it is refreshed here: a remote that moved since the last
        // fetch would otherwise read as stale. A branch the remote has never
        // had, or has since deleted, has nothing to fetch, and the tracking ref
        // left from when it existed is dropped so the lease does not compare
        // against it; any other failure is thrown, so it is not misreported as
        // a stale lease by the push.
        try {
          await run("git", ["-C", directory, "fetch", "origin", branch]);
        } catch (error) {
          if (!/couldn't find remote ref/i.test(commandFailureMessage(error))) {
            throw error;
          }
          await run("git", [
            "-C",
            directory,
            "update-ref",
            "-d",
            `refs/remotes/origin/${branch}`,
          ]);
        }

        // `--force-with-lease`: a previous call may have already pushed this
        // branch from a base that has since moved, or from before `switchTo`
        // rebuilt it — the remote is a still-open proposal to update, not
        // history to preserve. Having just fetched, the lease only guards the
        // gap between fetch and push: commits others added to the branch are
        // overwritten, not protected.
        await run("git", [
          "-C",
          directory,
          "push",
          "--force-with-lease",
          "--set-upstream",
          "origin",
          branch,
        ]);
      } finally {
        // Whatever happened, the developer gets their checkout back as they
        // left it. A branch switch carries their own uncommitted work across.
        await returnTo(directory, found);
      }

      let opened: string;
      try {
        const { stdout } = await run(
          "gh",
          [
            "pr",
            "create",
            "--draft",
            "--head",
            branch,
            "--title",
            message,
            "--body",
            body,
          ],
          { cwd: directory },
        );
        opened = stdout;
      } catch (error) {
        // The branch is on the host by now. A repo with pull requests turned
        // off, or a base branch nobody can open against, is a reason to say so
        // rather than to lose the push that already happened.
        return { kind: "pushed", branch, failure: commandFailureMessage(error) };
      }

      const result = pullRequestFrom(opened, "");
      return "url" in result
        ? { kind: "proposed", branch, url: result.url }
        : { kind: "pushed", branch, failure: result.failure };
    },

    async readChangedPaths(directory: Checkout, branch: Branch): Promise<string[]> {
      const base = await remoteDefaultBranch(directory);
      // Three dots, not two: diffed against the merge base rather than the
      // base branch's own tip, so a base that has moved on since the run
      // branched never shows up as part of the run's own diff.
      const { stdout } = await run("git", [
        "-C",
        directory,
        "diff",
        "--name-only",
        `origin/${base}...${branch}`,
      ]);
      return stdout.split("\n").filter((line) => line !== "");
    },

    async openDraftPullRequest(
      directory: Checkout,
      branch: Branch,
      ticket: Ticket,
      gist?: TicketGist,
      nits?: Nits,
      announcement?: Announcement,
    ): Promise<DraftPullRequestOpening> {
      // Only the git steps hold the checkout's lock. Opening the pull request
      // is a conversation with GitHub alone, and waiting on it would hold up
      // every other run of this project for no reason.
      let base: Branch;
      try {
        base = await withCheckoutLock(directory, async () => {
          // The remote's default branch, named rather than left to `gh` and
          // not read off the checkout's HEAD, which sessions move while runs
          // are in flight.
          const defaultBranch = await remoteDefaultBranch(directory);

          // By name, not by checking it out, and without upstream tracking: the
          // branch came back from the sandbox as a ref in this checkout, and the
          // developer's own checkout is never moved or reconfigured to push it.
          try {
            await run("git", ["-C", directory, "push", "origin", branch]);
          } catch (error) {
            // Most likely a branch of this name already on the host from an
            // earlier morning, which a checkout that has since been re-cloned
            // cannot see. Said plainly, because the raw push output does not.
            throw new Error(
              `Could not push ${branch} to ${ticket.repo}: ${commandFailureMessage(error)}`,
            );
          }
          return defaultBranch;
        });
      } catch (error) {
        // Everything that can fail in here fails before or at the push, so
        // the branch is still only in the checkout.
        return { kind: "unpushed", failure: commandFailureMessage(error) };
      }

      let opened: string;
      try {
        const { stdout } = await run(
          "gh",
          [
            "pr",
            "create",
            // Named rather than inferred: `gh` reads the base repo from the
            // remotes, preferring `upstream`, and only `origin` was ever
            // checked to be this project.
            "--repo",
            ticket.repo,
            "--draft",
            "--head",
            branch,
            "--base",
            base,
            "--title",
            ticket.title,
            "--body",
            pullRequestBody(ticket, gist, nits, announcement),
          ],
          { cwd: directory },
        );
        opened = stdout;
      } catch (error) {
        // The commits are on the host either way, so a morning whose pull
        // request could not be opened still produced work the developer can
        // find. The base is named, because a base the host does not have is
        // the likeliest reason `gh` refused, and it is not visible from
        // anything else in this message.
        return {
          kind: "pushed",
          failure: `could not open a pull request against ${base}: ${commandFailureMessage(error)}`,
        };
      }

      const result = pullRequestFrom(opened, ` against ${base}`);
      return "url" in result
        ? { kind: "opened", pullRequest: result.url }
        : { kind: "pushed", failure: result.failure };
    },

    async discardBranch(directory: Checkout, branch: Branch): Promise<void> {
      await withCheckoutLock(directory, async () => {
        // Asked first, because `git branch -D` treats a branch that is not
        // there as an error, and a run whose agent committed nothing never
        // fetched one back — which is the commonest way to arrive here.
        if (!(await hasBranch(directory, branch))) {
          return;
        }
        // `-D` rather than `-d`: the branch was never merged anywhere, which
        // is the whole reason it is being thrown away.
        await run("git", ["-C", directory, "branch", "-D", branch]);
      });
    },

    async hasReviewFindings(
      pullRequest: PullRequestUrl,
      since: Date,
    ): Promise<boolean> {
      // Inline comments — one per finding, on the line it is actually about —
      // not the pull request's own issue-level comments: that is the shape
      // `reviewPromptFor` asks the reviewing agent to post in. `--paginate`,
      // since a long-lived pull request can carry more than one page of
      // comments — without it only the oldest page is ever read.
      const { owner, repo, number } = pullRequestParts(pullRequest);
      const { stdout } = await run("gh", [
        "api",
        `repos/${owner}/${repo}/pulls/${number}/comments`,
        "--paginate",
        "--slurp",
      ]);

      return reviewFindingsIn(stdout, pullRequest).some(
        (finding) => finding.postedAt > since,
      );
    },

    async hasPostedReview(
      pullRequest: PullRequestUrl,
      since: Date,
    ): Promise<boolean> {
      // `--paginate`, for the same reason as `hasReviewFindings`: a long-lived
      // pull request's earlier reviews would otherwise push a later one past
      // the first page and out of sight.
      const { owner, repo, number } = pullRequestParts(pullRequest);
      const { stdout } = await run("gh", [
        "api",
        `repos/${owner}/${repo}/pulls/${number}/reviews`,
        "--paginate",
        "--slurp",
      ]);

      return reviewsPostedIn(stdout, pullRequest).some(
        (postedAt) => postedAt > since,
      );
    },

    async readApplyReviewAnswers(
      pullRequest: PullRequestUrl,
      since: Date,
    ): Promise<ApplyReviewAnswers> {
      const { owner, repo, number } = pullRequestParts(pullRequest);
      // The account `gh` is signed in as: the one the skill works for.
      const { stdout: signedInAs } = await run("gh", [
        "api",
        "user",
        "--jq",
        ".login",
      ]);
      const developer = login(signedInAs.trim());
      const { stdout } = await run("gh", [
        "api",
        "graphql",
        "-F",
        `owner=${owner}`,
        "-F",
        `repo=${repo}`,
        "-F",
        `pr=${number}`,
        "-f",
        `query=${APPLY_REVIEW_ANSWERS_QUERY}`,
      ]);

      return summarizeApplyReviewThreads(
        applyReviewThreadsFrom(parseApplyReviewAnswers(stdout, pullRequest)),
        since,
        developer,
      );
    },

    async markPullRequestReady(pullRequest: PullRequestUrl): Promise<void> {
      // Asked first, so a pull request already out of draft is left alone by
      // this check rather than by however `gh pr ready` chooses to answer it.
      const { stdout } = await run("gh", [
        "pr",
        "view",
        pullRequest,
        "--json",
        "isDraft",
        "--jq",
        ".isDraft",
      ]);
      if (stdout.trim() !== "true") {
        return;
      }
      await run("gh", ["pr", "ready", pullRequest]);
    },

    async demoteClosingReference(
      pullRequest: PullRequestUrl,
      ticket: Ticket,
    ): Promise<void> {
      // Read back first, so a body already demoted is left alone rather than
      // rewritten on `gh pr edit`'s own say-so.
      const { stdout } = await run("gh", ["pr", "view", pullRequest, "--json", "body"]);
      const where = `gh pr view ${pullRequest}`;
      const payload = jsonIn(stdout, where);
      const body = expectField(objectAt(payload, where).body, "string", "body", where);
      const closing = closingLine(ticket);
      const partOf = partOfLine(ticket);
      if (body.includes(partOf)) {
        return;
      }
      if (!body.includes(closing)) {
        throw new Error(
          `${where}: body carries neither ${JSON.stringify(closing)} nor ${JSON.stringify(partOf)}.`,
        );
      }
      await run("gh", ["pr", "edit", pullRequest, "--body", body.replace(closing, partOf)]);
    },

    async postComment(pullRequest: PullRequestUrl, body: string): Promise<void> {
      await run("gh", ["pr", "comment", pullRequest, "--body", body]);
    },

    async labelPullRequest(
      pullRequest: PullRequestUrl,
      label: PullRequestLabel,
    ): Promise<void> {
      // Named by the pull request's own URL, not the cwd: `clone`'s managed
      // location may hold a different repo, or none, by the time this runs.
      const { owner, repo } = pullRequestParts(pullRequest);
      // Best effort, but only for the one refusal the ticket scoped this
      // to: a label already there is not a reason to fail a call whose
      // real work is the add below. Anything else — an expired token, a
      // network drop — surfaces here rather than as a confusing failure
      // on the add.
      await createLabelUnlessPresent(`${owner}/${repo}`, label);
      await run("gh", ["pr", "edit", pullRequest, "--add-label", label]);
    },

    async readPullRequestLabels(pullRequest: PullRequestUrl): Promise<PullRequestLabel[]> {
      const { stdout } = await run("gh", [
        "pr",
        "view",
        pullRequest,
        "--json",
        "labels",
        "--jq",
        ".labels[].name",
      ]);
      return stdout.split("\n").filter(isPullRequestLabel);
    },

    async needsRebase(pullRequest: PullRequestUrl): Promise<boolean> {
      return resolveNeedsRebase(
        pullRequest,
        () => mergeStatusOf(pullRequest),
        rebaseRetryWait,
      );
    },

    async readMergeStatus(pullRequest: PullRequestUrl): Promise<MergeStatus> {
      return mergeStatusOf(pullRequest);
    },

    async readChecksStatus(pullRequest: PullRequestUrl, head: CommitSha): Promise<ChecksStatus> {
      return checksStatusFrom(await readRawChecksAt(pullRequest, head));
    },

    async readChecksPending(pullRequest: PullRequestUrl, head: CommitSha): Promise<boolean> {
      return (await readRawChecksAt(pullRequest, head)).some(isPending);
    },

    async readFailingChecks(pullRequest: PullRequestUrl, head: CommitSha): Promise<FailingCheck[]> {
      const { owner, repo } = pullRequestParts(pullRequest);
      const failing: FailingCheck[] = [];
      for (const check of (await readRawChecksAt(pullRequest, head)).filter(isRed)) {
        const link = check.detailsUrl ?? check.targetUrl;
        const runUrl = link !== undefined && isCheckRunUrl(link) ? link : undefined;
        failing.push({
          name: check.name ?? check.context ?? "unnamed check",
          errorLines: await errorLinesOf(repoSlug(`${owner}/${repo}`), runUrl),
          ...(runUrl !== undefined && { runUrl }),
        });
      }
      return failing;
    },

    async rerunFailedRuns(pullRequest: PullRequestUrl, head: CommitSha): Promise<boolean> {
      const { owner, repo } = pullRequestParts(pullRequest);
      let stdout: string;
      try {
        ({ stdout } = await run("gh", [
          "run",
          "list",
          "--repo",
          `${owner}/${repo}`,
          "--commit",
          head,
          "--limit",
          "100",
          "--json",
          "databaseId,attempt,conclusion",
        ]));
      } catch (error) {
        console.warn(`Could not list the workflow runs of ${head}: ${errorMessage(error)}`);
        return false;
      }
      const where = `workflow runs of ${head} in ${owner}/${repo}`;
      const listed = jsonIn(stdout, where);
      if (!Array.isArray(listed)) {
        throw new Error(`${where}: expected an array.`);
      }
      const runs = listed.map((entry) => {
        const candidate = objectAt(entry, where);
        return {
          databaseId: expectField(candidate.databaseId, "number", "databaseId", where),
          attempt: expectField(candidate.attempt, "number", "attempt", where),
          conclusion: expectField(candidate.conclusion, "string", "conclusion", where),
        };
      });
      // Any run past its first attempt means a re-run was made on this head,
      // so none is made again. The one case this misses: a read taken before
      // GitHub swaps in the new attempt still shows the run red at attempt 1.
      if (runs.some((candidate) => candidate.attempt > 1)) {
        return false;
      }
      let rerun = 0;
      for (const failure of runs.filter((candidate) => RERUNNABLE_CONCLUSIONS.has(candidate.conclusion))) {
        try {
          await run("gh", ["run", "rerun", String(failure.databaseId), "--failed", "--repo", `${owner}/${repo}`]);
          rerun += 1;
        } catch (error) {
          console.warn(`Could not re-run run ${failure.databaseId} of ${head}: ${errorMessage(error)}`);
        }
      }
      return rerun > 0;
    },

    async postReviewThread(pullRequest: PullRequestUrl, body: string): Promise<void> {
      const { owner, repo, number } = pullRequestParts(pullRequest);
      const endpoint = `repos/${owner}/${repo}/pulls/${number}`;
      const { stdout: files } = await run("gh", [
        "api",
        `${endpoint}/files`,
        "--jq",
        ".[0].filename // empty",
      ]);
      const path = files.trim();
      if (path === "") {
        throw new Error(`${pullRequest} changes no file to anchor a review thread to.`);
      }
      const { stdout: head } = await run("gh", ["api", endpoint, "--jq", ".head.sha"]);
      await run("gh", [
        "api",
        `${endpoint}/comments`,
        "-f",
        `body=${body}`,
        "-f",
        `commit_id=${commitSha(head.trim())}`,
        "-f",
        `path=${path}`,
        "-f",
        "subject_type=file",
      ]);
    },

    async readOpenReviewThreadBodies(pullRequest: PullRequestUrl): Promise<string[]> {
      const { owner, repo, number } = pullRequestParts(pullRequest);
      const { stdout } = await run("gh", [
        "api",
        "graphql",
        "-F",
        `owner=${owner}`,
        "-F",
        `repo=${repo}`,
        "-F",
        `pr=${number}`,
        "-f",
        `query=${OPEN_REVIEW_THREADS_QUERY}`,
      ]);
      const threads = (
        JSON.parse(stdout) as {
          data: { repository: { pullRequest: { reviewThreads: { nodes: OpenThread[] } } } };
        }
      ).data.repository.pullRequest.reviewThreads.nodes;
      return threads
        .filter((thread) => !thread.isResolved)
        .flatMap((thread) => thread.comments.nodes.slice(0, 1).map((comment) => comment.body));
    },

    async removeNeedsRebaseLabel(pullRequest: PullRequestUrl): Promise<void> {
      // Checked first, so a pull request that never carried the label — one
      // opened before the workflow labelled it, or in a project whose
      // workflow predates it — is left alone by this check rather than by
      // however `gh pr edit --remove-label` chooses to answer a label that
      // may not even exist on the repo yet.
      const { stdout } = await run("gh", [
        "pr",
        "view",
        pullRequest,
        "--json",
        "labels",
        "--jq",
        ".labels[].name",
      ]);
      const labels = stdout.split("\n").map((line) => line.trim());
      if (!labels.includes(NEEDS_REBASE_LABEL)) {
        return;
      }
      await run("gh", [
        "pr",
        "edit",
        pullRequest,
        "--remove-label",
        NEEDS_REBASE_LABEL,
      ]);
    },

    async pullRequestState(
      pullRequest: PullRequestUrl,
    ): Promise<PullRequestState> {
      const { stdout } = await run("gh", [
        "pr",
        "view",
        pullRequest,
        "--json",
        "state",
        "--jq",
        ".state",
      ]);
      return pullRequestStateFrom(
        stdout.trim(),
        `gh pr view ${pullRequest}`,
      );
    },

    async isPullRequestDraft(pullRequest: PullRequestUrl): Promise<boolean> {
      const { stdout } = await run("gh", [
        "pr",
        "view",
        pullRequest,
        "--json",
        "isDraft",
        "--jq",
        ".isDraft",
      ]);
      const answer = stdout.trim();
      if (answer !== "true" && answer !== "false") {
        throw new Error(
          `gh pr view ${pullRequest}: "isDraft" was neither true nor false: ${JSON.stringify(answer)}`,
        );
      }
      return answer === "true";
    },

    async listOpenPullRequests(repo: RepoSlug): Promise<OpenPullRequest[]> {
      const { stdout } = await run("gh", [
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--json",
        "url,body,labels,isCrossRepository",
        "--limit",
        String(OPEN_PULL_REQUEST_LIMIT),
      ]);
      return openPullRequestsFrom(stdout, repo);
    },

    async openPullRequestOn(
      repo: RepoSlug,
      branch: Branch,
    ): Promise<OpenPullRequest | undefined> {
      const { stdout } = await run("gh", [
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--head",
        branch,
        "--json",
        "url,body,labels",
        "--limit",
        "1",
      ]);
      return openPullRequestsFrom(stdout, repo)[0];
    },

    async readPullRequestHead(pullRequest: PullRequestUrl): Promise<CommitSha> {
      const { stdout } = await run("gh", [
        "pr",
        "view",
        pullRequest,
        "--json",
        "headRefOid",
        "--jq",
        ".headRefOid",
      ]);
      return commitSha(stdout.trim());
    },

    async readFirstCommit(repo: RepoSlug): Promise<CommitSha> {
      // One commit to a page, so the `last` page the `Link` header names is
      // the oldest commit. A repo with a single commit has no `Link` header,
      // and its only page is the first.
      const { stdout } = await run("gh", [
        "api",
        "--include",
        `repos/${repo}/commits?per_page=1`,
      ]);
      const last = /<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="last"/i.exec(stdout)?.[1];
      if (last === undefined) {
        return commitShaOfListing(stdout, repo);
      }
      const { stdout: oldest } = await run("gh", [
        "api",
        `repos/${repo}/commits?per_page=1&page=${last}`,
      ]);
      return commitShaOfListing(oldest, repo);
    },

    async readDefaultBranchCommitAt(repo: RepoSlug, instant: Date): Promise<CommitSha | undefined> {
      // No `sha` parameter, so the listing is the default branch's, newest
      // first and cut off at `until`. That is the newest commit reachable
      // from the branch's tip now whose commit date is before the instant,
      // which is the tip at that instant only for a history without merge
      // commits: a pull request's commit dated before the instant but merged
      // after it is listed first.
      const { stdout } = await run("gh", [
        "api",
        `repos/${repo}/commits?until=${instant.toISOString()}&per_page=1`,
      ]);
      const listed: unknown = jsonIn(stdout, `commits of ${repo}`);
      if (!Array.isArray(listed) || listed.length === 0) {
        return undefined;
      }
      return firstCommitShaIn(listed, repo);
    },

    async compareFilesSince(repo: RepoSlug, base: CommitSha): Promise<CommitComparison> {
      const defaultBranch = await defaultBranchOf(repo);
      // The first page only, one object a line: GitHub paginates a
      // comparison's commits, not its files. The files come on that first
      // page alone, up to the host's own limit; later pages carry none.
      const { stdout } = await run("gh", [
        "api",
        `repos/${repo}/compare/${base}...${defaultBranch}`,
        "--jq",
        ".files[]? | {path: .filename, status, previous: .previous_filename, changes, additions, deletions, patch}",
      ]);
      const files = stdout
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .map((line): ComparedFile => {
          const { path, status, previous, changes, additions, deletions, patch } = objectAt(jsonIn(line, `compare of ${repo}`), `compare of ${repo}`);
          if (typeof path !== "string") {
            throw new Error(`compare of ${repo}: a file has no path.`);
          }
          return {
            path,
            ...(typeof status === "string" && { status }),
            ...(typeof previous === "string" && { previous }),
            ...(typeof changes === "number" && { changes }),
            ...(typeof additions === "number" && { additions }),
            ...(typeof deletions === "number" && { deletions }),
            ...(typeof patch === "string" && { patch }),
          };
        });
      return { files, cutOff: files.length >= COMPARE_FILE_LIMIT };
    },

    async readPullRequestPaths(pullRequest: PullRequestUrl): Promise<string[]> {
      const listed = await listPullRequestFiles(pullRequest);
      return listed.flatMap(({ path, previous }) => (previous === undefined ? [path] : [previous, path]));
    },

    async readPullRequestFiles(
      pullRequest: PullRequestUrl,
      head: string,
    ): Promise<PullRequestFile[]> {
      const { owner, repo } = pullRequestParts(pullRequest);
      const where = `repos/${owner}/${repo}`;
      const files: PullRequestFile[] = [];
      for (const { path: file, status, previous } of await listPullRequestFiles(pullRequest)) {
        if (previous !== undefined) {
          // The path it left is deleted by the pull request, whatever the
          // bytes it arrives with.
          files.push({ path: previous });
        }
        if (status === "removed") {
          files.push({ path: file });
          continue;
        }
        const { stdout: content } = await run(
          "gh",
          [
            "api",
            "--header",
            "Accept: application/vnd.github.raw+json",
            `${where}/contents/${file}?ref=${head}`,
          ],
          { maxBuffer: 16 * 1024 * 1024 },
        );
        files.push({ path: file, content });
      }
      return files;
    },

    async listPullRequestsClosingIssues(
      repo: RepoSlug,
    ): Promise<ClosingPullRequest[]> {
      const { stdout } = await run("gh", [
        "pr",
        "list",
        "--repo",
        repo,
        "--state",
        "all",
        "--json",
        "number,state,headRefName,body,closingIssuesReferences",
        "--limit",
        String(CLOSING_PULL_REQUEST_LIMIT),
      ]);
      return closingPullRequestsFrom(stdout, repo);
    },

    async listFailingWorkflows(repo: RepoSlug): Promise<FailingWorkflow[]> {
      const defaultBranch = await defaultBranchOf(repo);
      const { stdout } = await run("gh", [
        "run",
        "list",
        "--repo",
        repo,
        "--branch",
        defaultBranch,
        "--limit",
        String(WORKFLOW_RUN_LIMIT),
        "--json",
        "workflowName,workflowDatabaseId,event,conclusion,url",
      ]);
      return failingWorkflowsFrom(stdout, repo);
    },

    async mergePullRequest(pullRequest: PullRequestUrl, head?: string, trailer?: MergeTrailer): Promise<void> {
      // Asked first: `gh pr merge --delete-branch` exits 0 on a pull request
      // that is already merged, deleting the branch without ever raising —
      // the one refusal the ticket names that would otherwise slip through
      // silently.
      const { stdout } = await run("gh", [
        "pr",
        "view",
        pullRequest,
        "--json",
        "state",
        "--jq",
        ".state",
      ]);
      if (stdout.trim() === "MERGED") {
        throw new Error(`Could not merge ${pullRequest}: already merged`);
      }
      // `--repo` (from the pull request's own URL, not the cwd, as
      // `labelPullRequest` above) keeps `--delete-branch` off whatever local
      // checkout the process happens to be running in: without it, gh also
      // deletes a same-named local branch, switching off it first if it's
      // checked out.
      const { owner, repo } = pullRequestParts(pullRequest);
      try {
        await run("gh", [
          "pr",
          "merge",
          pullRequest,
          "--merge",
          "--delete-branch",
          "--repo",
          `${owner}/${repo}`,
          ...(head === undefined ? [] : ["--match-head-commit", head]),
          ...(trailer === undefined ? [] : ["--body", trailer]),
        ]);
      } catch (error) {
        throw new Error(
          `Could not merge ${pullRequest}: ${commandFailureMessage(error)}`,
        );
      }
    },
  };
}

/**
 * `gh pr list` computes every open pull request's mergeability in one
 * background pass and answers `UNKNOWN` for all of them until it catches up —
 * asked for a project with 14 open pull requests, all 14 came back `UNKNOWN`.
 * Asking `gh pr view` for one pull request gets GitHub's settled answer, or an
 * honest `UNKNOWN` while that pull request's own computation is still
 * running, so this reads one pull request at a time rather than the list.
 *
 * Reads `mergeable` for conflicts. For one that does not conflict, `"behind"`
 * is the compare API's `behind_by` above zero — not `mergeStateStatus`, which
 * is a single prioritised status that reads `BEHIND` only when branch
 * protection demands up-to-date branches, and `DRAFT`, `BLOCKED` or `UNSTABLE`
 * outrank it.
 */
async function mergeStatusOf(pullRequest: PullRequestUrl): Promise<MergeStatus> {
  const { stdout } = await run("gh", [
    "pr",
    "view",
    pullRequest,
    "--json",
    "mergeable,baseRefName,headRefOid",
  ]);
  const at = `gh pr view ${pullRequest}`;
  const view = objectAt(jsonIn(stdout, at), at);
  switch (expectField(view.mergeable, "string", "mergeable", at)) {
    case "CONFLICTING":
      return "conflicting";
    case "MERGEABLE": {
      const base = expectField(view.baseRefName, "string", "baseRefName", at);
      const head = expectField(view.headRefOid, "string", "headRefOid", at);
      const { owner, repo } = pullRequestParts(pullRequest);
      const { stdout: behindBy } = await run("gh", [
        "api",
        `repos/${owner}/${repo}/compare/${base}...${head}`,
        "--jq",
        ".behind_by",
      ]);
      return Number(behindBy.trim()) > 0 ? "behind" : "clean";
    }
    default:
      return "unknown";
  }
}

/** One check as GitHub's `statusCheckRollup` reports it: a check run or a legacy status context. */
interface RawCheck {
  status?: string;
  conclusion?: string | null;
  state?: string;
  name?: string;
  context?: string;
  detailsUrl?: string;
  targetUrl?: string;
}

/** {@link RawCheck} conclusions and states that read a check as {@link ChecksStatus}'s `"red"`. */
const RED_CONCLUSIONS = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"]);
/**
 * Workflow-run conclusions `rerunFailedRuns` re-runs: failures that can come
 * of something outside the code. CANCELLED and ACTION_REQUIRED read red above
 * but are left out on purpose: someone cancelled the run, or it waits on an
 * approval, and a re-run answers neither.
 */
const RERUNNABLE_CONCLUSIONS = new Set(["failure", "timed_out"]);
const RED_STATES = new Set(["ERROR", "FAILURE"]);

/** The query behind {@link readRawChecksAt}: a commit's own rollup, which no later push changes. */
const COMMIT_CHECKS_QUERY = `query($owner: String!, $name: String!, $oid: GitObjectID!) {
  repository(owner: $owner, name: $name) {
    object(oid: $oid) {
      ... on Commit {
        statusCheckRollup {
          contexts(first: 100) {
            pageInfo { hasNextPage }
            nodes {
              __typename
              ... on CheckRun { name status conclusion detailsUrl }
              ... on StatusContext { context state targetUrl }
            }
          }
        }
      }
    }
  }
}`;

/** What {@link COMMIT_CHECKS_QUERY} answers, as far as {@link readRawChecksAt} reads it. */
interface CommitChecksResponse {
  data: {
    repository: {
      object: {
        statusCheckRollup: { contexts: { pageInfo: { hasNextPage: boolean }; nodes: RawCheck[] } } | null;
      } | null;
    };
  };
}

/**
 * The `statusCheckRollup` of commit `head` itself, each check a check run or a
 * legacy status context. A commit with no rollup has no checks at all. Throws
 * for a `head` GitHub does not know, and for more checks than one page holds:
 * either would otherwise read as green, so the gate leaves the pull request
 * for the developer.
 */
async function readRawChecksAt(pullRequest: PullRequestUrl, head: CommitSha): Promise<RawCheck[]> {
  const { owner, repo } = pullRequestParts(pullRequest);
  const { stdout } = await run("gh", [
    "api",
    "graphql",
    "-f",
    `query=${COMMIT_CHECKS_QUERY}`,
    "-f",
    `owner=${owner}`,
    "-f",
    `name=${repo}`,
    "-f",
    `oid=${head}`,
  ]);
  const { object } = (JSON.parse(stdout) as CommitChecksResponse).data.repository;
  if (object === null) {
    throw new Error(`GitHub does not know commit ${head} of ${pullRequest}`);
  }
  const contexts = object.statusCheckRollup?.contexts;
  if (contexts === undefined) {
    return [];
  }
  if (contexts.pageInfo.hasNextPage) {
    throw new Error(`Commit ${head} of ${pullRequest} has more checks than one page reads`);
  }
  return contexts.nodes;
}

/**
 * Whether `check` reads as red: a legacy status context's `state` is one of
 * {@link RED_STATES}, or a check run has completed with one of
 * {@link RED_CONCLUSIONS}. The one test the merge gate and the failing-check
 * review threads share, so they agree on what is red.
 */
function isRed(check: RawCheck): boolean {
  if (check.state !== undefined) {
    return RED_STATES.has(check.state);
  }
  return (
    check.status === "COMPLETED" &&
    check.conclusion !== undefined &&
    check.conclusion !== null &&
    RED_CONCLUSIONS.has(check.conclusion)
  );
}

/**
 * `checks`, `.statusCheckRollup`'s, read down to {@link ChecksStatus}:
 * a check run (`status`/`conclusion`) or a legacy status context (`state`),
 * mixed freely since a pull request may carry either kind. Red beats pending,
 * which beats green, and no checks at all reads `"none"` — CI has not created
 * its check runs yet (ADR 0017).
 */
function checksStatusFrom(checks: RawCheck[]): ChecksStatus {
  if (checks.some(isRed)) {
    return "red";
  }
  if (checks.length === 0) {
    return "none";
  }
  return checks.some(isPending) ? "pending" : "green";
}

/** Whether `check` is still running: a legacy status context neither `SUCCESS` nor red, or a check run not yet completed. */
function isPending(check: RawCheck): boolean {
  return check.state !== undefined ? check.state !== "SUCCESS" && !isRed(check) : check.status !== "COMPLETED";
}

/** How many of a failed run's error lines a review thread quotes. */
const ERROR_LINE_LIMIT = 20;

/**
 * The tail of the failed log `runUrl` links to, the last
 * {@link ERROR_LINE_LIMIT} non-blank lines of it, unfiltered: an assertion
 * diff or a stack frame is as much the error as the line that says "error".
 * The log is the one job's when the link names a job
 * (`/actions/runs/<id>/job/<id>`), else every failed job's in the run. None
 * when there is no link, it is not a GitHub Actions run, or its log cannot be
 * read, since the thread still names the check and links the run.
 */
async function errorLinesOf(repo: RepoSlug, runUrl: CheckRunUrl | undefined): Promise<string[]> {
  const match = runUrl === undefined ? null : /\/actions\/runs\/(\d+)(?:\/jobs?\/(\d+))?/.exec(runUrl);
  if (match === null) {
    return [];
  }
  const [, id, job] = match;
  try {
    const { stdout } = await run("gh", [
      "run",
      "view",
      id!,
      "--repo",
      repo,
      ...(job === undefined ? [] : ["--job", job]),
      "--log-failed",
    ]);
    return stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .slice(-ERROR_LINE_LIMIT);
  } catch {
    return [];
  }
}

/** Each review thread's resolved state and opening comment, for {@link RepoHost.readOpenReviewThreadBodies}. */
const OPEN_REVIEW_THREADS_QUERY = `
query($owner:String!,$repo:String!,$pr:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$pr){
  reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{body}}}}
}}}`;

/** One review thread as {@link OPEN_REVIEW_THREADS_QUERY} asks for it. */
interface OpenThread {
  isResolved: boolean;
  comments: { nodes: { body: string }[] };
}

/**
 * Every open thread the apply-pr-review skill answers: an unresolved review
 * thread's own comments, a review's non-empty body, and the pull request's
 * own comments — where a review body's reply lands, per the skill.
 */
const APPLY_REVIEW_ANSWERS_QUERY = `
query($owner:String!,$repo:String!,$pr:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$pr){
  reviewThreads(first:100){nodes{isResolved path line comments(first:50){nodes{author{login} body createdAt}}}}
  reviews(first:100){nodes{author{login} body submittedAt}}
  comments(first:100){nodes{author{login} body createdAt}}
}}}`;

/** One comment as {@link APPLY_REVIEW_ANSWERS_QUERY} asks for it. */
interface RawComment {
  author: Login;
  body: string;
  createdAt: string;
}

/** One review thread as {@link APPLY_REVIEW_ANSWERS_QUERY} asks for it. */
interface RawReviewThread {
  isResolved: boolean;
  location: string;
  comments: RawComment[];
}

/** One review as {@link APPLY_REVIEW_ANSWERS_QUERY} asks for it. */
interface RawReview {
  author: Login;
  body: string;
  submittedAt: string | null;
}

/** The pull request {@link APPLY_REVIEW_ANSWERS_QUERY} answers with, unwrapped from its connections. */
interface RawApplyReviewPullRequest {
  reviewThreads: RawReviewThread[];
  reviews: RawReview[];
  comments: RawComment[];
}

/**
 * `gh api graphql` with {@link APPLY_REVIEW_ANSWERS_QUERY}:
 * `{ data: { repository: { pullRequest: { reviewThreads, reviews, comments } } } }`,
 * each a `{ nodes }` connection. Checked here, so a `gh` error payload or a
 * schema that drifted says which field went missing.
 */
function parseApplyReviewAnswers(
  stdout: string,
  pullRequest: PullRequestUrl,
): RawApplyReviewPullRequest {
  const where = `gh api graphql for ${pullRequest}`;

  const response = jsonIn(stdout, where);

  const data = objectField(response, "data", where);
  const repository = objectField(data, "repository", where);
  const found = objectField(repository, "pullRequest", where);

  return {
    reviewThreads: nodesField(found, "reviewThreads", where).map(
      (thread, index) => {
        const at = `${where}: review thread ${index + 1}`;
        const { isResolved, path, line } = objectAt(thread, at);
        return {
          isResolved: expectField(isResolved, "boolean", "isResolved", at),
          location:
            typeof line === "number"
              ? `${expectField(path, "string", "path", at)}:${line}`
              : expectField(path, "string", "path", at),
          comments: nodesField(thread, "comments", at).map((comment, i) =>
            parseComment(comment, `${at}: comment ${i + 1}`),
          ),
        };
      },
    ),
    reviews: nodesField(found, "reviews", where).map((review, index) => {
      const at = `${where}: review ${index + 1}`;
      const { body, submittedAt } = objectAt(review, at);
      return {
        author: authorOf(review, at),
        body: expectField(body, "string", "body", at),
        submittedAt:
          submittedAt === null
            ? null
            : expectField(submittedAt, "string", "submittedAt", at),
      };
    }),
    comments: nodesField(found, "comments", where).map((comment, index) =>
      parseComment(comment, `${where}: comment ${index + 1}`),
    ),
  };
}

function parseComment(value: unknown, at: string): RawComment {
  const { body, createdAt } = objectAt(value, at);
  return {
    author: authorOf(value, at),
    body: expectField(body, "string", "body", at),
    createdAt: expectField(createdAt, "string", "createdAt", at),
  };
}

/**
 * The login of `value`'s `author`. GitHub answers `null` for an account
 * since deleted, which reads as GitHub's own `ghost` stand-in for one.
 */
function authorOf(value: unknown, at: string): Login {
  const { author } = objectAt(value, at);
  if (author === null) {
    return GHOST_LOGIN;
  }
  return login(
    expectField(objectAt(author, `${at}: author`).login, "string", "login", `${at}: author`),
  );
}

function objectAt(value: unknown, at: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new Error(`${at}: expected an object.`);
  }
  return value as Record<string, unknown>;
}

function objectField(
  value: unknown,
  field: string,
  at: string,
): Record<string, unknown> {
  const inner = objectAt(value, at)[field];
  if (typeof inner !== "object" || inner === null) {
    throw new Error(`${at}: "${field}" must be an object.`);
  }
  return inner as Record<string, unknown>;
}

/** The `nodes` of the `{ nodes }` connection at `field`. */
function nodesField(value: unknown, field: string, at: string): unknown[] {
  const nodes = objectField(value, field, at).nodes;
  if (!Array.isArray(nodes)) {
    throw new Error(`${at}: "${field}.nodes" must be an array.`);
  }
  return nodes;
}

function commentsFrom(nodes: RawComment[]): ApplyReviewComment[] {
  return nodes.map((comment) => ({
    author: comment.author,
    body: comment.body,
    postedAt: new Date(comment.createdAt),
  }));
}

/**
 * The threads {@link APPLY_REVIEW_ANSWERS_QUERY} found, in the shape
 * {@link summarizeApplyReviewThreads} reads.
 *
 * A review's own thread has no comments of its own on GitHub — its reply is
 * posted as one of the pull request's comments (`gh pr comment`, per the
 * skill) — so each review body's thread is built from the pull request's
 * comments, taken in posting order, each joining only reviews submitted
 * before it:
 *
 * - A marked reply answers the oldest review still awaiting a reply. With
 *   none awaiting, it joins the newest review, so its verdict still counts.
 *   The skill is free to abridge, reword or reflow the quote a reply opens
 *   with, so nothing here reads that quote: one marked reply answers one
 *   review body, whatever it quotes.
 * - Any other comment joins each review it opens quoting, so a reviewer
 *   quoting a review body to ask again reopens that review's thread.
 */
function applyReviewThreadsFrom(
  pullRequest: RawApplyReviewPullRequest,
): ApplyReviewThread[] {
  const threads: ApplyReviewThread[] = [];

  for (const thread of pullRequest.reviewThreads) {
    threads.push({
      resolved: thread.isResolved,
      author: thread.comments[0]?.author ?? GHOST_LOGIN,
      location: thread.location,
      comments: commentsFrom(thread.comments),
    });
  }

  const reviews = pullRequest.reviews
    .flatMap((review) => {
      if (review.body.trim() === "" || review.submittedAt === null) {
        return [];
      }
      const submittedAt = new Date(review.submittedAt);
      return [
        {
          author: review.author,
          body: review.body,
          submittedAt,
          comments: [
            { author: review.author, body: review.body, postedAt: submittedAt },
          ],
        },
      ];
    })
    .sort((a, b) => a.submittedAt.getTime() - b.submittedAt.getTime());

  const comments = commentsFrom(pullRequest.comments).sort(
    (a, b) => a.postedAt.getTime() - b.postedAt.getTime(),
  );

  for (const comment of comments) {
    const earlier = reviews.filter(
      (review) => review.submittedAt < comment.postedAt,
    );
    if (isMarkedReply(comment.body)) {
      const answered =
        earlier.find((review) => awaitsReply(review.comments)) ??
        earlier.at(-1);
      answered?.comments.push(comment);
    } else {
      for (const review of earlier) {
        if (opensQuoting(comment.body, review.body)) {
          review.comments.push(comment);
        }
      }
    }
  }

  for (const review of reviews) {
    threads.push({
      resolved: false,
      author: review.author,
      location: "review body",
      comments: review.comments,
    });
  }

  return threads;
}

/** Whether a thread's last comment is anything but a marked reply. */
function awaitsReply(comments: ApplyReviewComment[]): boolean {
  const last = comments.at(-1);
  return last === undefined || !isMarkedReply(last.body);
}

/**
 * Whether `comment` opens with a quote of a passage from `review`: how a
 * comment that is not a marked reply names the review body it speaks to. A
 * comment quoting nothing — a status comment, someone chiming in — belongs to
 * no review's thread.
 */
function opensQuoting(comment: string, review: string): boolean {
  const quoted: string[] = [];
  for (const line of comment.split("\n")) {
    if (!line.startsWith(">")) {
      break;
    }
    const text = line.replace(/^>\s?/, "").trim();
    if (text !== "") {
      quoted.push(text);
    }
  }
  return quoted.length > 0 && quoted.every((text) => review.includes(text));
}

/**
 * What `gh pr create`'s stdout came to: the pull request it opened, or the
 * sentence to report when it did not.
 *
 * `gh` answering with something that is not a pull request URL is a
 * different failure from `gh` refusing outright, and reporting it as the
 * second would say a pull request was refused that may well exist. `detail`
 * names what the pull request would have been opened against, for the one
 * caller that has a base to name.
 */
export function pullRequestFrom(
  stdout: string,
  detail: string,
): { url: PullRequestUrl } | { failure: string } {
  const answer = stdout.trim();
  if (isPullRequestUrl(answer)) {
    return { url: answer };
  }
  return {
    failure: `gh answered "${answer}" rather than a pull request URL, so a pull request${detail} may have been opened all the same`,
  };
}

/**
 * What the pull request says. With a gist, it opens with that sentence — what
 * the ticket asked for, in the implementing agent's own words — followed by a
 * blank line and the closing reference and draft note; without one, it is
 * just the closing reference and draft note. With nits, it closes with a
 * blank line and {@link NIT_SECTION_HEADING}, followed by the run's own list
 * — the section `reviewPromptFor` reads back to turn each nit into a review
 * finding of its own. On an announceable ticket the body also records the
 * run's verdict under {@link ANNOUNCEMENT_MARKER}: the announcement, or
 * "none", between the closing body and the nits.
 *
 * The closing reference is what links the two in GitHub's own UI. It closes
 * nothing by itself — the pull request is a draft, and only a merge acts on
 * it. It stays on its own line either way: a reviewing agent finds the
 * ticket by reading for it.
 */
function pullRequestBody(
  ticket: Ticket,
  gist?: TicketGist,
  nits?: Nits,
  announcement?: Announcement,
): string {
  const body = [
    closingLine(ticket),
    "",
    "Implemented by the morning loop, in a sandbox, from the ticket above.",
    "It opens as a draft; the manager marks it ready once an apply-review pass on it finishes. Merging it is yours, unless its ticket is turboable, when the manager may merge it itself.",
  ].join("\n");
  const withGist = gist === undefined ? body : [gist, "", body].join("\n");
  const withVerdict =
    ticket.announceable === true
      ? [withGist, "", ANNOUNCEMENT_MARKER, announcement ?? "none"].join("\n")
      : withGist;
  return nits === undefined
    ? withVerdict
    : [withVerdict, "", NIT_SECTION_HEADING, nits].join("\n");
}

/** The line {@link pullRequestBody} opens with, naming `ticket` as what the pull request closes. */
function closingLine(ticket: Ticket): string {
  return `Closes #${ticket.number}.`;
}

/**
 * What {@link closingLine} is rewritten to by {@link
 * RepoHost.demoteClosingReference}: none of GitHub's nine closing keywords,
 * so merging the pull request leaves `ticket` open.
 */
function partOfLine(ticket: Ticket): string {
  return `Part of #${ticket.number}.`;
}

/** Whether `directory` has a local branch named `of`. */
async function hasBranch(directory: Checkout, of: Branch): Promise<boolean> {
  try {
    await run("git", [
      "-C",
      directory,
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${of}`,
    ]);
    return true;
  } catch {
    return false;
  }
}

/** Whether any of `paths` differs from what the checkout has committed. */
async function hasChanges(
  directory: Checkout,
  paths: readonly string[],
): Promise<boolean> {
  const { stdout } = await run("git", [
    "-C",
    directory,
    "status",
    "--porcelain",
    "--",
    ...paths,
  ]);
  return stdout.trim() !== "";
}

/**
 * Puts the checkout on `branch`, rebuilding it from the current `HEAD` rather
 * than reusing whatever a previous run left it pointing at.
 *
 * Re-running the command while a proposal is still open updates that
 * proposal rather than failing, which is what makes re-scaffolding after a
 * convention changes the same command as scaffolding the first time. `-B`
 * resets an existing local `branch` in place instead of failing the way `-b`
 * does, and never touches the working tree — the checkout was already on the
 * commit `branch` is being pointed at — so it succeeds regardless of
 * uncommitted changes sitting on top of it.
 */
async function switchTo(directory: Checkout, branch: Branch): Promise<void> {
  await run("git", ["-C", directory, "checkout", "-B", branch]);
}

/**
 * Returns the checkout to where it was found.
 *
 * `checkout` covers a branch with commits on it and, as `-`, a detached HEAD.
 * It cannot reach a branch that has none — an empty repo, whose HEAD points at
 * a branch that does not exist yet — so HEAD is pointed back by hand rather
 * than leaving the developer standing on the branch this command made.
 */
async function returnTo(
  directory: Checkout,
  branch: Branch | undefined,
): Promise<void> {
  try {
    await run("git", ["-C", directory, "checkout", branch ?? "-"]);
  } catch (error) {
    if (branch === undefined) {
      throw error;
    }
    await run("git", [
      "-C",
      directory,
      "symbolic-ref",
      "HEAD",
      `refs/heads/${branch}`,
    ]);
  }
}

/**
 * What `gh` or `git` said, preferring its stderr over the exit-code message
 * `errorMessage` alone would give: `execFile` throws an error whose `message`
 * is its own "Command failed" summary, and the useful sentence is what the
 * process wrote to its error stream instead.
 */
function commandFailureMessage(error: unknown): string {
  const stderr = stderrOf(error).trim();
  return stderr !== "" ? stderr : errorMessage(error);
}

/**
 * The origin of the checkout whose root is exactly `directory`, or undefined
 * if there is no checkout there.
 *
 * The root has to match, because git answers questions about the nearest
 * enclosing repository: a plain directory inside one would otherwise look like
 * a checkout, and be committed and pushed into its parent.
 */
async function originOf(directory: string): Promise<string | undefined> {
  let toplevel: string;
  try {
    const { stdout } = await run("git", [
      "-C",
      directory,
      "rev-parse",
      "--show-toplevel",
    ]);
    toplevel = stdout.trim();
  } catch {
    return undefined;
  }

  if (!(await isSamePath(toplevel, directory))) {
    return undefined;
  }

  try {
    const { stdout } = await run("git", [
      "-C",
      directory,
      "remote",
      "get-url",
      "origin",
    ]);
    return stdout.trim();
  } catch {
    // A checkout with no origin is not this project's, whatever else it is.
    return "";
  }
}

async function isSamePath(one: string, other: string): Promise<boolean> {
  try {
    return (await realpath(one)) === (await realpath(other));
  } catch {
    return false;
  }
}

/**
 * Whether a remote URL names `repo`. Compares the `owner/repo` the URL ends
 * with, so the same project over HTTPS, SSH and the `git@` shorthand is the
 * same project.
 */
function isCloneOf(url: string, repo: RepoSlug): boolean {
  const segments = url
    .replace(/\.git$/, "")
    .split(/[/:]/)
    .filter((segment) => segment !== "");

  return segments.slice(-2).join("/").toLowerCase() === repo.toLowerCase();
}

/**
 * `stdout` parsed as JSON, naming `where` when it isn't valid JSON at all: a
 * malformed response is a `gh` failure, not a repo host with nothing to say.
 * Shared by every caller that reads a `gh` invocation's stdout down to a
 * typed shape of its own.
 */
function jsonIn(stdout: string, where: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (error) {
    throw new Error(`${where}: did not return JSON: ${errorMessage(error)}`);
  }
}

/**
 * The raw items across every page `stdout` — a `gh api --paginate --slurp`
 * call — carries: one JSON array per page, wrapped by `--slurp` into an outer
 * array, flattened here into the one list a caller reads. Throws naming
 * `where` when `stdout` isn't that shape at all: a malformed response is a
 * `gh` failure, not a repo host with zero items.
 */
function paginatedArrayIn(stdout: string, where: string): unknown[] {
  const payload = jsonIn(stdout, where);
  if (!Array.isArray(payload) || !payload.every(Array.isArray)) {
    throw new Error(`${where}: expected paginated arrays.`);
  }
  return payload.flat();
}

/**
 * The {@link ReviewFinding}s `stdout` — every page of `gh api
 * pulls/.../comments` — carries, each beside when it was posted. Read against
 * the declared shape and no other: a raw comment missing `path`, `line` or
 * `body` is not a finding in that shape, and is left out rather than counted,
 * which is what keeps this from also counting the aggregated report the
 * reviewer was told never to post as one comment.
 */
function reviewFindingsIn(
  stdout: string,
  pullRequest: PullRequestUrl,
): { finding: ReviewFinding; postedAt: Date }[] {
  const where = `gh api pulls comments for ${pullRequest}`;

  const findings: { finding: ReviewFinding; postedAt: Date }[] = [];
  for (const raw of paginatedArrayIn(stdout, where)) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const { path, line, body, created_at } = raw as Record<string, unknown>;
    if (
      typeof path !== "string" ||
      typeof line !== "number" ||
      typeof body !== "string" ||
      typeof created_at !== "string"
    ) {
      continue;
    }
    findings.push({ finding: { path, line, body }, postedAt: new Date(created_at) });
  }
  return findings;
}

/**
 * When each submitted review across every page of `stdout` — `gh api
 * pulls/.../reviews` — landed. A pending review, never submitted, carries no
 * `submitted_at` and is left out: it is not on the pull request for anyone to
 * read. A `DISMISSED` review is left out too: dismissing it is GitHub's own
 * way of saying it no longer stands. This still can't tell the agent's own
 * review apart from one a human or another bot submits on the same pull
 * request while the run is going — every review here posts under the same
 * credential the agent runs on — so a third party's review submitted mid-run
 * can still read as this run's own.
 */
function reviewsPostedIn(stdout: string, pullRequest: PullRequestUrl): Date[] {
  const where = `gh api pulls reviews for ${pullRequest}`;

  const postedAt: Date[] = [];
  for (const raw of paginatedArrayIn(stdout, where)) {
    if (typeof raw !== "object" || raw === null) {
      continue;
    }
    const { submitted_at, state } = raw as Record<string, unknown>;
    if (typeof submitted_at !== "string" || state === "DISMISSED") {
      continue;
    }
    postedAt.push(new Date(submitted_at));
  }
  return postedAt;
}

/**
 * The {@link OpenPullRequest}s `stdout` — `gh pr list --json url,body,labels,isCrossRepository`
 * — carries for `repo`. Read against the declared shape: a malformed entry
 * throws naming which one and why, rather than silently reporting fewer open
 * pull requests than the repo actually has.
 */
function openPullRequestsFrom(
  stdout: string,
  repo: RepoSlug,
): OpenPullRequest[] {
  const where = `gh pr list for ${repo}`;

  const payload = jsonIn(stdout, where);
  if (!Array.isArray(payload)) {
    throw new Error(`${where}: expected an array.`);
  }

  return payload.map((raw, index) => {
    const at = `${where}: pull request ${index + 1}`;
    const { url, body, labels, isCrossRepository } = objectAt(raw, at);
    const closes = closedTicketIn(expectField(body, "string", "body", at));
    const pullRequest: OpenPullRequest = {
      url: pullRequestUrl(expectField(url, "string", "url", at)),
      labels: labelsIn(labels, at),
    };
    return {
      ...pullRequest,
      ...(closes === undefined ? {} : { closes }),
      ...(isCrossRepository === true ? { crossRepository: true as const } : {}),
    };
  });
}

/**
 * `state`, as `gh pr view`'s or `gh pr list`'s own `state` field answers it:
 * `OPEN`, `MERGED` or `CLOSED`. Shared by `pullRequestState` and
 * `closingPullRequestsFrom`, the two readers of a pull request's state, so a
 * value neither reader recognises is refused the same way by both.
 */
function pullRequestStateFrom(state: string, where: string): PullRequestState {
  switch (state) {
    case "OPEN":
      return "open";
    case "MERGED":
      return "merged";
    case "CLOSED":
      return "closed";
    default:
      throw new Error(
        `${where}: "state" was none of OPEN, MERGED or CLOSED: ${JSON.stringify(state)}`,
      );
  }
}

/**
 * `gh pr list --state all --json number,state,headRefName,body,closingIssuesReferences`:
 * a JSON array of `{ number, state, headRefName, body, closingIssuesReferences }`,
 * one entry per pull request of `repo`, any state. What a spec review sweep
 * reads a supertask's closed sub-issues' pull requests with — see {@link
 * ClosingPullRequest}.
 */
function closingPullRequestsFrom(
  stdout: string,
  repo: RepoSlug,
): ClosingPullRequest[] {
  const where = `gh pr list --state all for ${repo}`;

  const payload = jsonIn(stdout, where);
  if (!Array.isArray(payload)) {
    throw new Error(`${where}: expected an array.`);
  }

  return payload.map((raw, index) => {
    const at = `${where}: pull request ${index + 1}`;
    const { number, state, headRefName, body, closingIssuesReferences } = objectAt(
      raw,
      at,
    );
    return {
      number: closingIssueNumber(number, "number", at),
      state: pullRequestStateFrom(
        expectField(state, "string", "state", at),
        at,
      ),
      branch: closingBranch(
        expectField(headRefName, "string", "headRefName", at),
        at,
      ),
      body: expectField(body ?? "", "string", "body", at),
      closesIssues: closingIssuesIn(closingIssuesReferences, at),
    };
  });
}

/**
 * How many of a repo's latest default-branch runs `listFailingWorkflows`
 * reads. A workflow whose latest run is older than this many runs is not seen.
 */
const WORKFLOW_RUN_LIMIT = 100;

declare const workflowIdBrand: unique symbol;

/** GitHub's database id of a workflow, which tells workflow files apart where their display names may not. */
type WorkflowId = number & { readonly [workflowIdBrand]: true };

/** Run events that belong to a pull request's head branch, not to the default branch itself. */
const PULL_REQUEST_EVENTS: ReadonlySet<string> = new Set(["pull_request", "pull_request_target"]);

/**
 * The failing workflows in `gh run list`'s JSON, which lists newest first:
 * each workflow is judged by its first run that has concluded, and named
 * once when that conclusion is `failure`. Workflows are told apart by id, not
 * display name, and pull-request runs are skipped: `--branch` matches a run's
 * head branch, so a fork's `main` would otherwise pass for the default branch.
 * Only `failure` counts: `timed_out`, `startup_failure` and `action_required`
 * are left out, as the ticket names `failure` alone.
 */
function failingWorkflowsFrom(stdout: string, repo: RepoSlug): FailingWorkflow[] {
  const where = `gh run list for ${repo}`;
  const payload = jsonIn(stdout, where);
  if (!Array.isArray(payload)) {
    throw new Error(`${where}: expected an array.`);
  }
  const judged = new Set<WorkflowId>();
  const failing: FailingWorkflow[] = [];
  payload.forEach((raw, index) => {
    const at = `${where}: run ${index + 1}`;
    const { workflowName, workflowDatabaseId, event, conclusion, url } = objectAt(raw, at);
    const name = expectField(workflowName, "string", "workflowName", at);
    const id = expectField(workflowDatabaseId, "number", "workflowDatabaseId", at) as WorkflowId;
    const concluded = expectField(conclusion, "string", "conclusion", at);
    if (PULL_REQUEST_EVENTS.has(expectField(event, "string", "event", at))) {
      return;
    }
    if (concluded === "" || judged.has(id)) {
      return;
    }
    judged.add(id);
    if (concluded !== "failure") {
      return;
    }
    const link = expectField(url, "string", "url", at);
    if (!isCheckRunUrl(link)) {
      throw new Error(`${at}: "url" is not an http(s) URL: ${link}`);
    }
    failing.push({ name, url: link });
  });
  return failing;
}

/** `value`, as the issue number `field` names it at `at`: a positive integer. */
function closingIssueNumber(
  value: unknown,
  field: string,
  at: string,
): IssueNumber {
  const number = expectField(value, "number", field, at);
  if (!isIssueNumber(number)) {
    throw new Error(
      `${at}: "${field}" must be a positive integer, got ${number}.`,
    );
  }
  return number;
}

/** `value`, as the branch name git would accept, or thrown naming the offending value. */
function closingBranch(value: string, at: string): Branch {
  if (!isBranch(value)) {
    throw new Error(`${at}: "headRefName" is not a branch name git would accept: ${value}`);
  }
  return branch(value);
}

/**
 * `closingIssuesReferences` as `gh pr list` answers it: an array of issue
 * objects, each kept as its own repo and number — a pull request can close an
 * issue in another repo, and `repository` is how GitHub names which one on
 * every entry here, unlike `number` alone.
 */
function closingIssuesIn(value: unknown, at: string): ClosingIssue[] {
  if (!Array.isArray(value)) {
    throw new Error(`${at}: "closingIssuesReferences" must be an array.`);
  }
  return value.map((entry) => {
    const issue = objectAt(entry, at);
    return {
      repo: closingIssueRepo(issue, at),
      number: closingIssueNumber(issue.number, "closingIssuesReferences.number", at),
    };
  });
}

/**
 * The repo `closingIssuesReferences` names a closing issue with: `owner/repo`,
 * built from its own `repository: { name, owner: { login } }` — the shape
 * `gh pr list` answers with, distinct from `repository_url`'s URL shape
 * `gh-issue-tracker.ts` parses.
 */
function closingIssueRepo(issue: Record<string, unknown>, at: string): RepoSlug {
  const repository = objectField(issue, "repository", at);
  const owner = objectField(repository, "owner", at);
  const login = expectField(owner.login, "string", "owner.login", at);
  const name = expectField(repository.name, "string", "repository.name", at);
  const slug = `${login}/${name}`;
  if (!isRepoSlug(slug)) {
    throw new Error(
      `${at}: "repository" did not name a repo slug: ${JSON.stringify(slug)}`,
    );
  }
  return slug;
}

/**
 * The label names `gh pr list`'s own `labels` field carries, filtered to
 * those shaped like a {@link PullRequestLabel} — GitHub's label rules are
 * looser than the ones this repo's own labelling verbs enforce, and a name
 * this repo could never itself apply is left out rather than reported.
 *
 * A missing or non-string `name` is not that: it is `gh` answering outside
 * its declared shape, so it throws the way the rest of a malformed entry does
 * (see {@link openPullRequestsFrom}), rather than being silently filtered out
 * alongside a genuine label this repo just can't apply.
 */
function labelsIn(value: unknown, at: string): PullRequestLabel[] {
  if (!Array.isArray(value)) {
    throw new Error(`${at}: "labels" must be an array.`);
  }
  return value.flatMap((label) => {
    const name = expectField(
      objectAt(label, at).name,
      "string",
      "labels.name",
      at,
    );
    return isPullRequestLabel(name) ? [name] : [];
  });
}

/** Every file `pullRequest` changes, from the listing alone: no contents are read. */
async function listPullRequestFiles(
  pullRequest: PullRequestUrl,
): Promise<{ path: string; status: string; previous?: string }[]> {
  const { owner, repo, number } = pullRequestParts(pullRequest);
  const listing = `repos/${owner}/${repo}/pulls/${number}/files`;
  const { stdout: listed } = await run("gh", [
    "api",
    listing,
    "--paginate",
    "--jq",
    ".[] | {filename, status, previous_filename}",
  ]);
  const files: { path: string; status: string; previous?: string }[] = [];
  for (const line of listed.split("\n").filter((entry) => entry.trim() !== "")) {
    const at = `gh api ${listing}`;
    const { filename, status, previous_filename } = objectAt(jsonIn(line, at), at);
    const path = expectField(filename, "string", "filename", at);
    const kind = expectField(status, "string", "status", at);
    files.push(
      kind === "renamed"
        ? { path, status: kind, previous: expectField(previous_filename, "string", "previous_filename", at) }
        : { path, status: kind },
    );
  }
  return files;
}

/** The owner, repo and number a pull request's own URL names. */
function pullRequestParts(
  url: PullRequestUrl,
): { owner: string; repo: string; number: string } {
  const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
  const [, owner, repo, number] = match ?? [];
  if (owner === undefined || repo === undefined || number === undefined) {
    throw new Error(`${url} does not look like a GitHub pull request URL.`);
  }
  return { owner, repo, number };
}

/**
 * Sets `origin/HEAD` to the remote's default branch when the checkout has
 * none. Best effort: a remote still empty has no default branch to name.
 * Every failure of `set-head --auto` (an `ls-remote`) is swallowed on purpose,
 * network and auth ones included; a missing `origin/HEAD` surfaces later as
 * `remoteDefaultBranch`'s refusal, at the sandbox's image build and at handover.
 */
async function recordRemoteHead(directory: Checkout): Promise<void> {
  try {
    await run("git", [
      "-C",
      directory,
      "symbolic-ref",
      "--quiet",
      "refs/remotes/origin/HEAD",
    ]);
    return;
  } catch {
    // Missing: set it below.
  }
  try {
    await run("git", [
      "-C",
      directory,
      "remote",
      "set-head",
      "origin",
      "--auto",
    ]);
  } catch {
    // Nothing on the remote to name yet.
  }
}

/**
 * Fast-forwards the branch the checkout is on to what its remote has.
 *
 * A reused clone is otherwise frozen at whenever it was made: the reviews and
 * pull-request clones the sandbox takes of it start at its HEAD, so every one
 * would start from that day's code and fight everything merged since.
 *
 * Fast-forward only. A branch with commits its remote lacks, or uncommitted
 * work the incoming changes would overwrite, is refused rather than rebased,
 * merged or reset — none of those are this adapter's to decide, and running on
 * the stale code instead is the failure this exists to stop. Uncommitted work
 * the update does not touch is carried across. A branch with no upstream (a
 * detached HEAD, an empty repo) has nothing to catch up to and is left alone,
 * apart from `origin/HEAD`, which is still recorded if the checkout has none.
 */
async function catchUp(directory: Checkout): Promise<void> {
  try {
    await run("git", ["-C", directory, "fetch", "--quiet", "origin"]);
    await recordRemoteHead(directory);
    if (!(await hasUpstream(directory))) {
      return;
    }
    await run("git", [
      "-C",
      directory,
      "merge",
      "--ff-only",
      "--quiet",
      "@{upstream}",
    ]);
  } catch (error) {
    throw new Error(
      `${directory} cannot be brought up to date with its remote: ${commandFailureMessage(error)}. Bring it level with its upstream by hand, then run this again.`,
    );
  }
}

/** The branch the checkout is on, or undefined on a detached HEAD. */
async function currentBranch(
  directory: Checkout,
): Promise<Branch | undefined> {
  const { stdout } = await run("git", [
    "-C",
    directory,
    "branch",
    "--show-current",
  ]);
  const name = stdout.trim();
  if (name === "") {
    return undefined;
  }
  if (!isBranch(name)) {
    throw new TypeError(
      `git answered a branch name this adapter cannot use: ${name}`,
    );
  }
  return name;
}

async function hasUpstream(directory: Checkout): Promise<boolean> {
  try {
    await run("git", [
      "-C",
      directory,
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{upstream}",
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `gh` failed because it could not resolve the repository.
 *
 * GitHub answers a repo that is not there and a private repo the credential
 * cannot see with the same message, deliberately, so this cannot tell them
 * apart. Callers say both in the one sentence rather than asserting the first.
 */
function isUnresolvable(error: unknown): boolean {
  const stderr = stderrOf(error);
  return /could not resolve to a repository|HTTP 404/i.test(stderr);
}

/** Whether `gh label create` failed because the label is already there. */
/**
 * Creates `name` in `repo`, with `description` when given. A label already
 * there is not a failure; any other refusal is.
 */
async function createLabelUnlessPresent(
  repo: string,
  name: string,
  description?: string,
): Promise<void> {
  const options = description === undefined ? [] : ["--description", description];
  try {
    await run("gh", ["label", "create", name, "--repo", repo, ...options]);
  } catch (error) {
    if (!isAlreadyExists(error)) {
      throw error;
    }
  }
}

function isAlreadyExists(error: unknown): boolean {
  const stderr = stderrOf(error);
  return /already exists/i.test(stderr);
}

/** Whether `gh api` failed because what it asked for is not there: HTTP 404. */
/** What `read` answers, or `undefined` where GitHub answers that what it reads is not there; any other failure still throws. */
async function undefinedIfNotFound<T>(read: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return /HTTP 404/i.test(stderrOf(error));
}

/** Whether `gh api` failed because the repo's Pages site is already there. */
function isPagesAlreadyEnabled(error: unknown): boolean {
  const stderr = stderrOf(error);
  return /GitHub Pages is already enabled/i.test(stderr);
}

/** What a failed `gh` or `git` call wrote to stderr; empty when the error carries none. */
function stderrOf(error: unknown): string {
  return typeof error === "object" && error !== null && "stderr" in error
    ? String(error.stderr)
    : "";
}

/**
 * The sha of the one commit a `repos/<repo>/commits?per_page=1` answer lists,
 * whether or not response headers precede its JSON.
 */
function commitShaOfListing(stdout: string, repo: RepoSlug): CommitSha {
  const body = stdout.slice(stdout.indexOf("["));
  return firstCommitShaIn(jsonIn(body, `commits of ${repo}`), repo);
}

/** `repo`'s default branch, as `gh repo view` names it. */
async function defaultBranchOf(repo: RepoSlug): Promise<Branch> {
  const { stdout } = await run("gh", ["repo", "view", repo, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"]);
  const name = stdout.trim();
  if (!isBranch(name)) {
    throw new Error(`${repo}: its default branch is not a branch name git would accept: ${name}`);
  }
  return branch(name);
}

/** The sha of the first commit in an already parsed listing. */
function firstCommitShaIn(listed: unknown, repo: RepoSlug): CommitSha {
  const first: unknown = Array.isArray(listed) ? listed[0] : undefined;
  const sha = objectAt(first, `first commit of ${repo}`).sha;
  if (typeof sha !== "string") {
    throw new Error(`commits of ${repo}: the commit has no sha.`);
  }
  return commitSha(sha);
}
