import type {
  CommitSha,
  IssueTracker,
  RepoHost,
  RepoSlug,
  Ticket,
  UiReviewKind,
} from "./ports/index.ts";

/** The verbs a gather calls, narrowed to what it needs. */
export interface UiChangesPorts {
  tracker: Pick<IssueTracker, "listReviews">;
  repoHost: Pick<RepoHost, "readFirstCommit" | "readDefaultBranchCommitAt" | "compareFilesSince">;
}

/** The file extensions that make a file part of a project's UI. */
const UI_EXTENSIONS = [".tsx", ".css", ".html"] as const;

/** One UI file changed since the base, with its patch where there is one. */
export interface UiFile {
  path: string;
  patch?: string;
}

/**
 * The UI changes since a project's last review of a kind: the commit they are
 * counted from, and the UI files changed since, in the order the host lists
 * them.
 */
export interface UiChanges {
  outcome: "changes";
  base: CommitSha;
  files: UiFile[];
  /**
   * Whether the change is too big to hand over whole: the host cut its
   * comparison off, or a UI file came without a patch. Never dropped — the
   * files that came are all still listed.
   */
  tooBig: boolean;
}

/**
 * A review of the kind is open, so the project is not offered another: there
 * is nothing to count the changes since until it closes.
 */
export interface OpenReview {
  outcome: "open-review";
  review: Ticket;
}

/**
 * Gathers the UI changes in `repo` since its last review of `kind`: the
 * default branch's commit at the instant the closed review with the largest
 * `closedAt` closed, or the repo's first commit where none closed.
 *
 * The caller supplies a project that declares `ui: true`; this reads no
 * registry.
 */
export async function gatherUiChanges(
  ports: UiChangesPorts,
  repo: RepoSlug,
  kind: UiReviewKind,
): Promise<UiChanges | OpenReview> {
  const reviews = await ports.tracker.listReviews(repo, kind);
  const open = reviews.find(({ closedAt }) => closedAt === undefined);
  if (open !== undefined) {
    return { outcome: "open-review", review: open.ticket };
  }
  const lastClosedAt = reviews
    .flatMap(({ closedAt }) => (closedAt === undefined ? [] : [closedAt]))
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const base =
    (lastClosedAt && (await ports.repoHost.readDefaultBranchCommitAt(repo, lastClosedAt))) ??
    (await ports.repoHost.readFirstCommit(repo));
  const { files, cutOff } = await ports.repoHost.compareFilesSince(repo, base);
  const uiFiles = files.filter(({ path }) => UI_EXTENSIONS.some((extension) => path.endsWith(extension)));
  return { outcome: "changes", base, files: uiFiles, tooBig: cutOff || uiFiles.some(({ patch }) => patch === undefined) };
}
