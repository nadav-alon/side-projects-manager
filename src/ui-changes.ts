import type {
  CommitSha,
  ComparedFile,
  IssueTracker,
  RepoHost,
  RepoSlug,
  Ticket,
  UiReviewKind,
} from "./ports/index.ts";

/** The verbs a gather calls, narrowed to what it needs. */
export interface UiChangesPorts {
  tracker: Pick<IssueTracker, "listUiReviewTickets">;
  repoHost: Pick<RepoHost, "readFirstCommit" | "readDefaultBranchCommitAt" | "compareFilesSince">;
}

/** The file extensions that make a file part of a project's UI. */
const UI_EXTENSIONS = [".tsx", ".css", ".html"] as const;

/**
 * One UI file changed since the base: its path and line counts, never its
 * patch. A patch is read for a review kind only once that kind is offered, so
 * a standup stays small however much the UI changed.
 */
export type UiFile = Omit<ComparedFile, "patch" | "changes">;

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
  const reviews = await ports.tracker.listUiReviewTickets(repo, kind);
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
  const isUi = (path: string): boolean => UI_EXTENSIONS.some((extension) => path.endsWith(extension));
  // A file renamed out of a UI name counts too: the UI lost a file.
  const uiFiles = files.filter(({ path, previous }) => isUi(path) || (previous !== undefined && isUi(previous)));
  return {
    outcome: "changes",
    base,
    files: uiFiles.map(withoutPatch),
    tooBig: cutOff || uiFiles.some(lacksPatchForSize),
  };
}

function withoutPatch({ patch: _patch, changes: _changes, ...file }: ComparedFile): UiFile {
  return file;
}

/**
 * Whether a file has no patch because it is too big to diff. A pure rename
 * has none either, with nothing changed in it, and is not too big.
 */
function lacksPatchForSize({ patch, status, changes }: ComparedFile): boolean {
  return patch === undefined && !(status === "renamed" && changes === 0);
}
