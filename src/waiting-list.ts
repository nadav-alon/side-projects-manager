import type {
  MergeStatus,
  PullRequestLabel,
  PullRequestUrl,
  RepoHost,
  RepoSlug,
} from "./ports/index.ts";

/** The verbs a gather calls, narrowed to what it needs. */
export interface WaitingListPorts {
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
      return { repo, pullRequests };
    }),
  );
}
