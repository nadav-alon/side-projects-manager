import type {
  IssueTracker,
  MergeStatus,
  PullRequestLabel,
  PullRequestUrl,
  RepoHost,
  IssueReference,
  Login,
  OpenIssue,
  RepoSlug,
  Ticket,
} from "./ports/index.ts";
import { errorMessage } from "./error-message.ts";
import {
  carriesLabel,
  isRepoOwner,
  NEEDS_GRILLING_LABEL,
  NEEDS_INFO_LABEL,
  NEEDS_TRIAGE_LABEL,
  READY_FOR_AGENT_LABEL,
  READY_FOR_HUMAN_LABEL,
  sameRepo,
} from "./ports/index.ts";

/**
 * The triage labels the waiting list groups open issues by, as
 * `docs/agents/triage-labels.md` spells them. `wontfix` is left out: nothing
 * waits on it.
 */
const WAITING_TRIAGE_LABELS = [
  NEEDS_TRIAGE_LABEL,
  NEEDS_INFO_LABEL,
  NEEDS_GRILLING_LABEL,
  READY_FOR_AGENT_LABEL,
  READY_FOR_HUMAN_LABEL,
] as const;

export type WaitingTriageLabel = (typeof WAITING_TRIAGE_LABELS)[number];

/** The verbs a gather calls, narrowed to what it needs. */
export interface WaitingListPorts {
  tracker: Pick<IssueTracker, "listOpenIssues">;
  repoHost: Pick<
    RepoHost,
    "listOpenPullRequests" | "isPullRequestDraft" | "readMergeStatus"
  >;
}

/** One open pull request, as the waiting list reports it. */
export interface WaitingPullRequest {
  url: PullRequestUrl;
  draft: boolean;
  /** What the pull request's mergeability reads as at the time of the gather. */
  merge: MergeStatus;
  labels: readonly PullRequestLabel[];
}

/**
 * A ticket as the waiting list reports it: with the account that opened it
 * (`null` for an account GitHub no longer has) and whether that account is the
 * developer, the repo's owner. A ticket another account opened is the
 * developer's to see, never one standup applies anything to unasked.
 */
export type WaitingTicket = Ticket & { author: Login | null; byDeveloper: boolean };

/** The ticket of `issue`, with its author and whether the developer opened it. */
function waitingTicket(repo: RepoSlug, { ticket, author }: OpenIssue): WaitingTicket {
  return { ...ticket, author, byDeveloper: isRepoOwner(repo, author) };
}

/** A `ready-for-agent` ticket held back by tickets still open. */
export interface BlockedTicket {
  ticket: WaitingTicket;
  /** Each still-open blocker, by repo and number, whichever repo it lives in. */
  blockers: readonly IssueReference[];
}

/** What one project waits on the developer for. */
export interface ProjectWaiting {
  repo: RepoSlug;
  pullRequests: WaitingPullRequest[];
  /**
   * The open issues carrying each triage label, newest first. Every label is
   * present, with none where no issue carries it; an issue carrying two is
   * listed under both. Each is a `Ticket` only as the shape the port lists an
   * open issue in: a `needs-triage` or `needs-info` one is not yet work the
   * loop may take.
   */
  issuesByLabel: Record<WaitingTriageLabel, WaitingTicket[]>;
  /**
   * The open issues carrying none of the labels `issuesByLabel` groups by,
   * newest first: nobody has triaged them.
   */
  unlabelled: WaitingTicket[];
  /**
   * Whether the project has more open issues than the tracker reads, so
   * `issuesByLabel`, `unlabelled` and `blockedTickets` hold only the newest of them.
   */
  truncated: boolean;
  /** The `ready-for-agent` tickets with an open blocker, newest first. */
  blockedTickets: BlockedTicket[];
  /**
   * The open issues of this repo that block another open issue here without
   * carrying `ready-for-agent`, newest first, each with its labels and its own
   * open blockers: the links `blockedTickets` cannot show, so a chain can be
   * followed to its free link.
   */
  unreadyBlockers: UnreadyBlocker[];
}

/** An open blocker that is not `ready-for-agent`, with what holds it back. */
export interface UnreadyBlocker {
  ticket: WaitingTicket;
  labels: readonly string[];
  /** Each still-open blocker of it, by repo and number, whichever repo it lives in. */
  blockers: readonly IssueReference[];
}

/**
 * Gathers, per project, what it waits on the developer for. Pure data: no
 * rendering, and no judgment of which of it needs the developer first.
 *
 * The caller supplies `repos`: the registered, unpaused projects. This reads
 * neither the registry nor a project's paused state. A project whose gather
 * fails is warned about and left out, so one refusal does not blank the rest.
 */
export async function gatherWaitingList(
  ports: WaitingListPorts,
  repos: readonly RepoSlug[],
): Promise<ProjectWaiting[]> {
  const gathered = await Promise.all(
    repos.map(async (repo): Promise<ProjectWaiting | undefined> => {
      try {
        return await gatherProject(ports, repo);
      } catch (error) {
        console.warn(`Could not gather ${repo}'s waiting list: ${errorMessage(error)}`);
        return undefined;
      }
    }),
  );
  return gathered.filter((waiting) => waiting !== undefined);
}

export async function gatherProject(ports: WaitingListPorts, repo: RepoSlug): Promise<ProjectWaiting> {
  const open = await ports.repoHost.listOpenPullRequests(repo);
  const pullRequests = await Promise.all(
    open.map(async ({ url, labels }) => ({
      url,
      draft: await ports.repoHost.isPullRequestDraft(url),
      merge: await ports.repoHost.readMergeStatus(url),
      labels,
    })),
  );
  const { issues, truncated } = await ports.tracker.listOpenIssues(repo);
  const issuesByLabel = Object.fromEntries(
    WAITING_TRIAGE_LABELS.map((label) => [
      label,
      issues
        .filter((issue) => carriesLabel(issue.labels, label))
        .map((issue) => waitingTicket(repo, issue)),
    ]),
  ) as Record<WaitingTriageLabel, WaitingTicket[]>;
  const unlabelled = issues
    .filter((issue) => !WAITING_TRIAGE_LABELS.some((label) => carriesLabel(issue.labels, label)))
    .map((issue) => waitingTicket(repo, issue));
  const blockedTickets = issues
    .filter((issue) => issue.eligible && issue.openBlockers.length > 0)
    .map((issue) => ({ ticket: waitingTicket(repo, issue), blockers: issue.openBlockers }));
  const named = new Set(
    issues.flatMap((issue) =>
      issue.openBlockers.filter((blocker) => sameRepo(blocker.repo, repo)).map((blocker) => blocker.number),
    ),
  );
  const unreadyBlockers = issues
    .filter((issue) => !issue.eligible && named.has(issue.ticket.number))
    .map((issue) => ({ ticket: waitingTicket(repo, issue), labels: issue.labels, blockers: issue.openBlockers }));
  return { repo, pullRequests, issuesByLabel, unlabelled, truncated, blockedTickets, unreadyBlockers };
}
