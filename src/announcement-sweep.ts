import { errorMessage } from "./error-message.ts";
import type { InvocationState } from "./invocation-state.ts";
import type {
  AnnouncementCandidate,
  AnnouncementJudge,
  Clock,
  ClosingPullRequest,
  IssueTracker,
  RepoHost,
  RepoSlug,
} from "./ports/index.ts";
import { ANNOUNCEMENT_MARKER, announcementComment } from "./ports/index.ts";

/** How far back a project's first announcement sweep reads: the backfill. */
export const FIRST_SWEEP_DAYS = 30;

/**
 * How long after a ticket closed a failed judgement of it is retried. Past
 * it the sweep moves on, so one ticket the judge can never answer for cannot
 * pin the watermark.
 */
export const RETRY_DAYS = 2;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The verbs the sweep calls, narrowed to what it needs. */
export interface AnnouncementSweepPorts {
  tracker: Pick<IssueTracker, "listClosedForAnnouncement" | "comment">;
  repoHost: Pick<RepoHost, "listPullRequestsClosingIssues">;
  judge: AnnouncementJudge;
  clock: Pick<Clock, "now">;
}

/** What an announcement sweep of one project came to. */
export interface AnnouncementSweepOutcome {
  repo: RepoSlug;
  /** How many tickets the judge was asked about. */
  judged: number;
  /** How many announcements were posted. */
  posted: number;
  /** Why the sweep could not finish, when it could not. */
  error?: string;
}

/**
 * An announcement sweep of one project: judges every ticket closed as
 * completed since the project's watermark that is a supertask, or an
 * announceable ticket, carries no announcement comment, and whose closing
 * pull request records no verdict of a run. The judge writes an announcement,
 * which the sweep posts as a marker comment on the ticket, or none, which
 * posts nothing. A project with no watermark starts `FIRST_SWEEP_DAYS` back.
 *
 * The watermark moves to the instant the sweep started, so each ticket is
 * judged once. A read the tracker cut off moves it only to the last ticket
 * read, so the next sweep continues from there. A ticket the judge or the
 * tracker failed on, closed within `RETRY_DAYS`, holds it back to that
 * ticket's close time, so the next sweep tries it again; an older one is
 * given up on. Never throws.
 */
export async function announcementSweep(
  ports: AnnouncementSweepPorts,
  state: Pick<InvocationState, "projectStates" | "recordAnnouncementWatermark">,
  repo: RepoSlug,
): Promise<AnnouncementSweepOutcome> {
  const startedAt = ports.clock.now();
  const outcome: AnnouncementSweepOutcome = { repo, judged: 0, posted: 0 };
  try {
    const since =
      state.projectStates().get(repo)?.announcementWatermark ??
      new Date(startedAt.getTime() - FIRST_SWEEP_DAYS * DAY_MS);
    const { candidates, truncated } = await ports.tracker.listClosedForAnnouncement(repo, since);
    const due = candidates.filter(
      ({ ticket, announced }) => !announced && (ticket.supertask === true || ticket.announceable === true),
    );
    const last = candidates[candidates.length - 1];
    let reachedTo = truncated && last !== undefined ? last.closedAt : startedAt;
    const retryFrom = new Date(startedAt.getTime() - RETRY_DAYS * DAY_MS);
    if (due.length > 0) {
      const closing = await ports.repoHost.listPullRequestsClosingIssues(repo);
      for (const candidate of due) {
        const pullRequest = closingOf(candidate, closing);
        if (pullRequest !== undefined && recordsVerdict(pullRequest)) {
          continue;
        }
        try {
          outcome.judged += 1;
          const announcement = await ports.judge.judge({
            ticket: candidate.ticket,
            body: candidate.body,
            ...(pullRequest !== undefined && { pullRequestBody: pullRequest.body }),
          });
          if (announcement !== undefined) {
            await ports.tracker.comment(candidate.ticket, announcementComment(announcement));
            outcome.posted += 1;
          }
        } catch (error: unknown) {
          outcome.error = errorMessage(error);
          if (candidate.closedAt >= retryFrom && candidate.closedAt < reachedTo) {
            reachedTo = candidate.closedAt;
          }
        }
      }
    }
    state.recordAnnouncementWatermark(repo, reachedTo);
  } catch (error: unknown) {
    outcome.error = errorMessage(error);
  }
  return outcome;
}

/** The pull request among `closing` that closes `candidate`, a merged one in preference to any other. */
function closingOf(
  candidate: AnnouncementCandidate,
  closing: readonly ClosingPullRequest[],
): ClosingPullRequest | undefined {
  const closes = closing.filter(({ closesIssues }) =>
    closesIssues.some(({ repo, number }) => repo === candidate.ticket.repo && number === candidate.ticket.number),
  );
  return closes.find(({ state }) => state === "merged") ?? closes[0];
}

/** Whether a run recorded its verdict, the text or "none", under the marker in `pullRequest`'s body. */
function recordsVerdict(pullRequest: ClosingPullRequest): boolean {
  return pullRequest.body.split("\n").some((line) => line.trim() === ANNOUNCEMENT_MARKER);
}
