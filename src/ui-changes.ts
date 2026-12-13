import type {
  AppName,
  CommitSha,
  ComparedFile,
  IssueTracker,
  ReleaseTag,
  RepoHost,
  RepoSlug,
  Ticket,
  UiReviewKind,
} from "./ports/index.ts";
import { isReleaseTag, milliseconds, repoOwner, repoSlug } from "./ports/index.ts";
import { packagePins } from "./package-pins.ts";

/** The verbs a gather calls, narrowed to what it needs. */
export interface UiChangesPorts {
  tracker: Pick<IssueTracker, "listUiReviewTickets">;
  repoHost: Pick<RepoHost, "readFirstCommit" | "readDefaultBranchCommitAt" | "compareFilesSince" | "readFile" | "readFileAt">;
}

/**
 * The file extensions that make a file part of a project's UI: in the
 * repo-wide series and in an app's own folder. An app's kit files are decided
 * by {@link isKitTestOrDoc} instead, whatever their extension.
 */
const UI_EXTENSIONS = [".tsx", ".css", ".html"] as const;

/** The manifest whose diff or text carries the household-ui pin. */
const MANIFEST = "package.json";

/** The folder of a monorepo's shared UI kit, whose files count toward every app. */
const KIT_FOLDER = "ui/";

/** The kit's docs folder, whose files never restyle an app. */
const KIT_DOCS_FOLDER = `${KIT_FOLDER}docs/`;

/** Whether a kit file is a test, a Markdown file or under the docs folder: it cannot restyle an app. */
function isKitTestOrDoc(path: string): boolean {
  return path.startsWith(KIT_DOCS_FOLDER) || path.endsWith(".md") || /\.test\.[^/]*$/.test(path);
}

/** The folder an app lives in, under a monorepo's `apps/`. */
function appFolder(app: AppName): string {
  return `apps/${app}/`;
}

/** The household-ui kit's repo name, the `<package>` of its pin, and its owner. */
const KIT = "household-ui";
const KIT_OWNER = repoOwner(repoSlug("nadav-alon/household-ui"));

/** The household-ui pin as a patch line carries it. */
const PIN_IN_PATCH = /github:nadav-alon\/household-ui#([^"'\s,]+)/;

/**
 * One file changed since the base that bears on the UI: its path and line
 * counts, never its patch. A UI file's patch is read for a review kind only
 * once that kind is offered, so a standup stays small however much the UI
 * changed.
 */
export type UiFile = Omit<ComparedFile, "patch" | "changes">;

/**
 * The household-ui pin where it changed: the tag it had at the base and the
 * tag it has at the compared head, either `null` where the pin was absent.
 */
export interface PinChange {
  from: ReleaseTag | null;
  to: ReleaseTag | null;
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
  /** The household-ui pin change since `base`; absent where the pin is unchanged. */
  pin?: PinChange;
  /**
   * Whether the change is too big to hand over whole: the host cut its
   * comparison off, or a UI file came without a patch (the host sends none for
   * a binary file such as a font, nor for an oversized one, and the two cannot
   * be told apart). Never dropped — the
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
 * A review of the kind was filed less than {@link REVIEW_INTERVAL_MS} ago, so
 * the project is not offered another yet: a kind is offered at most once a
 * week. `review` is the newest ticket of the kind, `filedAt` its creation.
 */
export interface RecentReview {
  outcome: "recent-review";
  review: Ticket;
  filedAt: Date;
}

/** How long after a review of a kind is filed the project is offered no other of it. */
const REVIEW_INTERVAL_MS = milliseconds(7 * 24 * 60 * 60 * 1000);

/**
 * Gathers the UI changes in `repo` since its last review of `kind`: the
 * default branch's commit at the instant the closed review with the largest
 * `closedAt` closed, or the repo's first commit where none closed. A
 * monorepo's apps each have a series of their own: given an `app`, "its
 * reviews" are only those naming it, and the repo-wide reading above holds for
 * that app alone, so another app's review closing never moves this app's base.
 *
 * An open review wins; then a review of the kind filed less than
 * {@link REVIEW_INTERVAL_MS} before `now`, open or closed, comes back as `recent-review` with no compare
 * made.
 *
 * Given an `app`, only the reviews whose `App:` line names it count, and only
 * the UI files under its folder (`apps/<app>/`) and every file under the kit's
 * folder (`ui/`) except its tests and docs are listed. A review whose body
 * names no app (see {@link reviewApp}) counts for no app's series: it neither blocks, sets a base nor starts the 7-day gap.
 * The household-ui pin change is the repo's, not an app's: it comes back with
 * every app's changes, even where the app has no UI file. Without an `app`,
 * the repo is one series and every review counts.
 *
 * The caller supplies a project that declares `ui: true`; this reads no
 * registry.
 */
export async function gatherUiChanges(
  ports: UiChangesPorts,
  repo: RepoSlug,
  kind: UiReviewKind,
  now: Date,
  app?: AppName,
): Promise<UiChanges | OpenReview | RecentReview> {
  const reviews = (await ports.tracker.listUiReviewTickets(repo, kind)).filter(
    (review) => app === undefined || review.app === app,
  );
  const open = reviews.find(({ closedAt }) => closedAt === undefined);
  if (open !== undefined) {
    return { outcome: "open-review", review: open.ticket };
  }
  const newest = reviews.reduce<(typeof reviews)[number] | undefined>(
    (latest, review) => (latest === undefined || review.createdAt > latest.createdAt ? review : latest),
    undefined,
  );
  if (newest !== undefined && now.getTime() - newest.createdAt.getTime() < REVIEW_INTERVAL_MS) {
    return { outcome: "recent-review", review: newest.ticket, filedAt: newest.createdAt };
  }
  const lastClosedAt = reviews
    .flatMap(({ closedAt }) => (closedAt === undefined ? [] : [closedAt]))
    .sort((a, b) => b.getTime() - a.getTime())[0];
  const base =
    (lastClosedAt && (await ports.repoHost.readDefaultBranchCommitAt(repo, lastClosedAt))) ??
    (await ports.repoHost.readFirstCommit(repo));
  const { files, cutOff } = await ports.repoHost.compareFilesSince(repo, base);
  const isUi = (path: string): boolean => isUiPath(path, app);
  // A file renamed out of a UI name counts too: the UI lost a file.
  const listed: UiFile[] = [];
  let tooBig = cutOff;
  for (const file of files) {
    const { patch: _patch, changes: _changes, ...listing } = file;
    if (isUi(file.path) || (file.previous !== undefined && isUi(file.previous))) {
      listed.push(listing);
      tooBig ||= lacksPatchForSize(file);
    }
  }
  const pin = await pinChange(ports.repoHost, repo, base, files, cutOff);
  return { outcome: "changes", base, files: listed, ...(pin && { pin }), tooBig };
}

/**
 * Whether a path is UI for the series of `app`, or of the whole repo without
 * one. An app's series takes its kit files whatever their extension, bar tests
 * and docs; every other path needs a UI extension, and under an app must lie in
 * its folder.
 */
function isUiPath(path: string, app: AppName | undefined): boolean {
  if (app !== undefined && path.startsWith(KIT_FOLDER)) {
    return !isKitTestOrDoc(path);
  }
  const hasUiExtension = UI_EXTENSIONS.some((extension) => path.endsWith(extension));
  return hasUiExtension && (app === undefined || path.startsWith(appFolder(app)));
}

/**
 * How the household-ui pin moved since `base`, or `undefined` where it did
 * not. Read from the root manifest's patch; where the manifest came without
 * one, or the comparison was cut off so it may be missing from the listing,
 * from the manifest itself at `base` and on the default branch.
 */
async function pinChange(
  repoHost: UiChangesPorts["repoHost"],
  repo: RepoSlug,
  base: CommitSha,
  files: ComparedFile[],
  cutOff: boolean,
): Promise<PinChange | undefined> {
  const manifest = files.find(({ path }) => path === MANIFEST);
  if (manifest === undefined && !cutOff) {
    return undefined;
  }
  const change =
    manifest?.patch !== undefined && !cutOff
      ? pinInPatch(manifest.patch)
      : {
          from: pinIn(await repoHost.readFileAt(repo, MANIFEST, base)),
          to: pinIn(await repoHost.readFile(repo, MANIFEST)),
        };
  return change.from === change.to ? undefined : change;
}

/** The household-ui tag a manifest's text pins, or `null` where it pins none. */
function pinIn(manifest: string | undefined): ReleaseTag | null {
  return (manifest !== undefined && packagePins(manifest, KIT_OWNER).find(({ package: name }) => name === KIT)?.tag) || null;
}

/** The household-ui tags a manifest's patch removes and adds, `null` where it does neither. */
function pinInPatch(patch: string): PinChange {
  const tagOn = (marker: "-" | "+"): ReleaseTag | null => {
    for (const line of patch.split("\n")) {
      const tag = line.startsWith(marker) ? PIN_IN_PATCH.exec(line)?.[1] : undefined;
      if (tag !== undefined && isReleaseTag(tag)) {
        return tag;
      }
    }
    return null;
  };
  return { from: tagOn("-"), to: tagOn("+") };
}

/**
 * Whether a file has no patch because it is too big to diff. A pure rename
 * has none either, with nothing changed in it, and is not too big.
 */
function lacksPatchForSize({ patch, status, changes }: ComparedFile): boolean {
  return patch === undefined && !(status === "renamed" && changes === 0);
}
