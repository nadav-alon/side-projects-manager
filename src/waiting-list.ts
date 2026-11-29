import type {
  IssueTracker,
  MergeStatus,
  PullRequestLabel,
  PullRequestUrl,
  RepoHost,
  RepoSlug,
  Ticket,
} from "./ports/index.ts";
import {
  NEEDS_TRIAGE_LABEL,
  READY_FOR_AGENT_LABEL,
  READY_FOR_HUMAN_LABEL,
} from "./ports/index.ts";

/** `needs-info`, as `docs/agents/triage-labels.md` spells it. */
const NEEDS_INFO_LABEL = "needs-info";

/**
 * The triage labels the waiting list groups open issues by, as
 * `docs/agents/triage-labels.md` spells them. `wontfix` is left out: nothing
 * waits on it.
 */
const WAITING_TRIAGE_LABELS = [
  NEEDS_TRIAGE_LABEL,
  NEEDS_INFO_LABEL,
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

/** What one project waits on the developer for. */
export interface ProjectWaiting {
  repo: RepoSlug;
  pullRequests: WaitingPullRequest[];
  /**
   * The open issues carrying each triage label, newest first. Every label is
   * present, with none where no issue carries it; an issue carrying two is
   * listed under both.
   */
  issuesByLabel: Record<WaitingTriageLabel, Ticket[]>;
}

/**
 * Gathers, per project, what it waits on the developer for. Pure data: no
 * rendering, and no judgment of which of it needs the developer first.
 */
export async function gatherWaitingList(
  ports: WaitingListPorts,
  repos: readonly RepoSlug[],
): Promise<ProjectWaiting[]> {
  return Promise.all(
    repos.map(async (repo) => {
      const open = await ports.repoHost.listOpenPullRequests(repo);
      const pullRequests = await Promise.all(
        open.map(async ({ url, labels }) => ({
          url,
          draft: await ports.repoHost.isPullRequestDraft(url),
          merge: await ports.repoHost.readMergeStatus(url),
          labels,
        })),
      );
      const { issues } = await ports.tracker.listOpenIssues(repo);
      const carrying = (label: WaitingTriageLabel): Ticket[] =>
        issues
          .filter((issue) => issue.labels.some((name) => name.toLowerCase() === label))
          .map((issue) => issue.ticket);
      const issuesByLabel = {
        [NEEDS_TRIAGE_LABEL]: carrying(NEEDS_TRIAGE_LABEL),
        [NEEDS_INFO_LABEL]: carrying(NEEDS_INFO_LABEL),
        [READY_FOR_AGENT_LABEL]: carrying(READY_FOR_AGENT_LABEL),
        [READY_FOR_HUMAN_LABEL]: carrying(READY_FOR_HUMAN_LABEL),
      };
      return { repo, pullRequests, issuesByLabel };
    }),
  );
}
