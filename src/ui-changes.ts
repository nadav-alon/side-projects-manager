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

/** The manifest whose diff carries the household-ui pin, listed with its patch. */
const MANIFEST = "package.json";

/**
 * One file changed since the base that bears on the UI: its path and line
 * counts, never the patch of a UI file. A UI file's patch is read for a review
 * kind only once that kind is offered, so a standup stays small however much
 * the UI changed. The root `package.json` alone keeps its patch, for the
 * household-ui pin; it is small.
 */
export type UiFile = Omit<ComparedFile, "patch" | "changes"> & { patch?: string };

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
    files: files.filter((file) => uiFiles.includes(file) || file.path === MANIFEST).map(withoutBulk),
    tooBig: cutOff || uiFiles.some(lacksPatchForSize),
  };
}

function withoutBulk({ patch, changes: _changes, ...file }: ComparedFile): UiFile {
  return file.path === MANIFEST && patch !== undefined ? { ...file, patch } : file;
}

/**
 * Whether a file has no patch because it is too big to diff. A pure rename
 * has none either, with nothing changed in it, and is not too big.
 */
function lacksPatchForSize({ patch, status, changes }: ComparedFile): boolean {
  return patch === undefined && !(status === "renamed" && changes === 0);
}
