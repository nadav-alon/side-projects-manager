import { RESUME_COMMAND, type Halt } from "./halt.ts";
import type {
  ChecksStatus,
  RecentlyClosedIssues,
  LandedAnnouncements,
  IssueNumber,
  IssueReference,
  IssueTracker,
  OpenIssue,
  OpenIssues,
  ProjectState,
  PullRequestUrl,
  RegisteredProject,
  RepoHost,
  RepoSlug,
  Store,
  Ticket,
  TicketKind,
} from "./ports/index.ts";
import {
  NEEDS_REBASE,
  isSupertask,
  localDay,
  pullRequestUrl,
  ticketKey,
  ticketKind,
} from "./ports/index.ts";
import { errorMessage } from "./error-message.ts";
import { SUMMARY_TITLE_PREFIX } from "./summary.ts";
import { selectionQueue, type ProjectVerdict } from "./selection.ts";

/** How far back the board reads closed issues, for its Done column. */
export const DONE_WINDOW_DAYS = 7;

/** How far back the board reads announcements, for its Landed tab. */
export const LANDED_WINDOW_DAYS = 30;

const DAY = 24 * 60 * 60 * 1000;

/**
 * Everything the board reads, and nothing it writes: each port is narrowed to
 * the read verbs the board calls, so the board cannot write to GitHub or to
 * the manager's documents through them.
 */
export interface BoardPorts {
  store: Pick<Store, "loadRegistry" | "loadState">;
  tracker: Pick<IssueTracker, "listOpenIssues" | "listRecentlyClosedIssues" | "listLandedAnnouncements" | "listSubIssues">;
  repoHost: Pick<
    RepoHost,
    | "listPullRequestsClosingIssues"
    | "isPullRequestDraft"
    | "readPullRequestHead"
    | "readChecksStatus"
    | "readPullRequestLabels"
  >;
  /** Whether the loop is halted: the one fact about the whole loop the Queue tab states. */
  halt: Pick<Halt, "engaged">;
  now(): Date;
}

/**
 * The pull request an issue's work sits in, as the board's card shows it — or,
 * where reading its state failed, just its url and why, so one failed read
 * costs that card its state rather than the project its issues.
 */
export type BoardPullRequest =
  | {
      url: PullRequestUrl;
      draft: boolean;
      checks: ChecksStatus;
      needsRebase: boolean;
    }
  | { url: PullRequestUrl; error: string };

/** How many of a supertask's sub-issues are closed, of how many. */
export interface SubIssueCounts {
  closed: number;
  total: number;
}

/**
 * The supertask an issue belongs to. `title` is absent
 * where the parent is in neither the project's open issues nor those closed in
 * the Done window — closed longer ago, or in another repo, which the tracker
 * does not report a parent of.
 */
export interface BoardParent {
  number: IssueNumber;
  title?: string;
}

/**
 * One issue on the board. `kind` is what the loop treats it as: anything but
 * `implementation` is a loop machine ticket, and `parent` is what it serves.
 * `queuePosition` is its place among its project's eligible tickets in the
 * loop's own order, absent where the loop would not select it.
 */
export interface BoardIssue {
  number: IssueNumber;
  title: string;
  url: string;
  state: "open" | "closed";
  closedAt?: string;
  labels: readonly string[];
  kind: TicketKind;
  supertask: boolean;
  /** A supertask's own sub-issue counts, 0 of 0 when it has none; absent on any other issue. */
  subIssueCounts?: SubIssueCounts;
  parent?: BoardParent;
  /** Absent on a closed issue, whose blockers the board does not read — not the same as none. */
  openBlockers?: readonly IssueReference[];
  /** Absent on a closed issue, whose pull request the board does not read. */
  pullRequest?: BoardPullRequest;
  queuePosition?: number;
}

/** An announcement landed on the board's Landed tab: a ticket closed as completed, and what it is worth. */
export interface BoardLanded {
  number: IssueNumber;
  title: string;
  url: string;
  /** Whether the ticket is a supertask, whose entry the tab shows larger. */
  supertask: boolean;
  announcement: string;
  closedAt: string;
}

/** A project whose reads succeeded. */
export interface BoardProject {
  repo: RepoSlug;
  paused: boolean;
  /**
   * Absent for a paused project, which the loop never considers. Computed
   * with the tickets worked today passed over, as the loop does, but not with
   * the pull requests a run holds at this moment: a ticket a live run is
   * working may show as selectable.
   */
  verdict?: ProjectVerdict;
  /** Where the loop walks this project among the others, from 0; absent when it has no eligible ticket. */
  queueRank?: number;
  /** More open issues than one read keeps: what the board and queue show for this project was cut off. */
  truncated: boolean;
  /**
   * More issues closed in the Done window than one read keeps. The read is newest first, so only
   * the Done column's oldest cards are missing: the board marks its count open-ended rather than warning.
   */
  doneTruncated: boolean;
  /** More tickets closed as completed in the window than one read keeps: the Landed tab's list for this project was cut off. */
  landedTruncated: boolean;
  /**
   * Why this project's announcements could not be read, when they could not: the rest of the
   * project is still shown, and only its Landed list is missing.
   */
  landedError?: string;
  issues: BoardIssue[];
  /** The announcements on tickets closed as completed in the last {@link LANDED_WINDOW_DAYS} days, newest first. */
  landed: BoardLanded[];
}

/** A project whose read failed, with why. */
export interface BoardProjectError {
  repo: RepoSlug;
  paused: boolean;
  error: string;
}

export interface BoardSnapshot {
  generatedAt: string;
  /**
   * Whether the halt is engaged, so no trigger will work the queue until
   * `resume`. `undefined` when the halt could not be read: the board then
   * claims nothing either way.
   */
  halted?: boolean | undefined;
  /** The command that clears the halt: {@link RESUME_COMMAND}, carried so the page never spells it itself. */
  resumeCommand: string;
  projects: (BoardProject | BoardProjectError)[];
}

interface FailedProject {
  kind: "failed";
  repo: RepoSlug;
  paused: boolean;
  error: string;
}

interface ProjectRead {
  kind: "read";
  project: RegisteredProject;
  open: OpenIssues;
  closed: RecentlyClosedIssues;
  landed: LandedAnnouncements;
  /** Why `landed` is empty because its read failed, when it did. */
  landedError?: string;
  pullRequests: Map<IssueNumber, BoardPullRequest>;
  supertaskCounts: Map<IssueNumber, SubIssueCounts>;
}

const issueUrl = (ticket: Pick<Ticket, "repo" | "number">) =>
  `https://github.com/${ticket.repo}/issues/${ticket.number}`;

const isSummary = (ticket: Ticket) => ticket.title.startsWith(SUMMARY_TITLE_PREFIX);

/**
 * The board's data, assembled afresh through the read ports: every registered
 * project, paused and private ones included, with the loop's own queue order and verdicts
 * from `selectionQueue`, its open issues and those closed in the last
 * {@link DONE_WINDOW_DAYS} days. A project whose read fails comes back as its
 * error rather than failing the rest. Summary issues are left out.
 */
export async function boardSnapshot(ports: BoardPorts): Promise<BoardSnapshot> {
  const now = ports.now();
  const since = new Date(now.getTime() - DONE_WINDOW_DAYS * DAY);
  const [registry, state, halted] = await Promise.all([
    ports.store.loadRegistry(),
    ports.store.loadState(),
    // A halt file that cannot be read must not take the board down with it.
    ports.halt.engaged().catch(() => undefined),
  ]);

  const reads = await Promise.all(
    registry.map(async (project): Promise<ProjectRead | FailedProject> => {
      try {
        return await readProject(ports, project, since, new Date(now.getTime() - LANDED_WINDOW_DAYS * DAY));
      } catch (error) {
        return { kind: "failed", repo: project.repo, paused: project.paused, error: errorMessage(error) };
      }
    }),
  );

  // A paused project is read for the board but never considered by the loop,
  // so it stays out of the queue.
  const readable = reads.filter(
    (read): read is ProjectRead => read.kind === "read" && !read.project.paused,
  );
  const projectStates = new Map<RepoSlug, ProjectState>(state.projects);
  const workedToday = new Set(
    state.workedToday?.day === localDay(now) ? state.workedToday.tickets.map(ticketKey) : [],
  );
  const queue = selectionQueue({
    registry: readable.map(({ project }) => project),
    projectStates,
    issues: new Map(readable.map(({ project, open }) => [project.repo, open])),
    passingOver: { passesOver: (ticket) => workedToday.has(ticketKey(ticket)) },
    // Which pull requests a run holds right now is the live invocation's, not
    // anything stored, so the board cannot read it.
    pullRequestsInProgress: new Set(),
  });

  return {
    generatedAt: now.toISOString(),
    halted,
    resumeCommand: RESUME_COMMAND,
    projects: reads.map((read): BoardProject | BoardProjectError => {
      if (read.kind === "failed") {
        return { repo: read.repo, paused: read.paused, error: read.error };
      }
      const rank = queue.findIndex((entry) => entry.project.repo === read.project.repo);
      const entry = queue[rank];
      const eligible = entry?.eligible ?? [];
      const board: BoardProject = {
        repo: read.project.repo,
        paused: read.project.paused,
        ...(entry !== undefined && { verdict: entry.outcome.verdict }),
        ...(eligible.length > 0 && { queueRank: rank }),
        truncated: read.open.truncated,
        doneTruncated: read.closed.truncated,
        landedTruncated: read.landed.truncated,
        ...(read.landedError !== undefined && { landedError: read.landedError }),
        issues: issuesOf(read, eligible),
        landed: read.landed.announcements
          .filter(({ ticket }) => !isSummary(ticket))
          .map(({ ticket, announcement, closedAt }) => ({
            number: ticket.number,
            title: ticket.title,
            url: issueUrl(ticket),
            supertask: isSupertask(ticket),
            announcement,
            closedAt: closedAt.toISOString(),
          })),
      };
      return board;
    }),
  };
}

async function readProject(
  ports: BoardPorts,
  project: RegisteredProject,
  since: Date,
  landedSince: Date,
): Promise<ProjectRead> {
  const [open, closed, landed, closing] = await Promise.all([
    ports.tracker.listOpenIssues(project.repo),
    ports.tracker.listRecentlyClosedIssues(project.repo, since),
    // A failed landed read costs only the Landed list: it reads more than the rest together, so it
    // is the read a dropped connection most often lands on.
    ports.tracker.listLandedAnnouncements(project.repo, landedSince).then(
      (read) => ({ read }),
      (error: unknown) => ({ read: { announcements: [], truncated: false }, error: errorMessage(error) }),
    ),
    ports.repoHost.listPullRequestsClosingIssues(project.repo),
  ]);

  const pullRequests = new Map<IssueNumber, BoardPullRequest>();
  const openPullRequests = closing.filter(({ state }) => state === "open");
  const shownPullRequests = await Promise.all(
    openPullRequests.map(({ number }) =>
      readPullRequest(
        ports,
        pullRequestUrl(`https://github.com/${project.repo}/pull/${number}`),
      ),
    ),
  );
  for (const [index, pullRequest] of openPullRequests.entries()) {
    const shown = shownPullRequests[index] as BoardPullRequest;
    for (const closes of pullRequest.closesIssues) {
      if (closes.repo === project.repo && !pullRequests.has(closes.number)) {
        pullRequests.set(closes.number, shown);
      }
    }
  }

  const supertaskCounts = new Map<IssueNumber, SubIssueCounts>();
  await Promise.all(
    [...open.issues, ...closed.issues]
      .filter(({ ticket }) => isSupertask(ticket))
      .map(async ({ ticket }) => {
        const subIssues = await ports.tracker.listSubIssues(ticket);
        supertaskCounts.set(ticket.number, {
          closed: subIssues.filter((sub) => sub.closed).length,
          total: subIssues.length,
        });
      }),
  );

  return {
    kind: "read",
    project,
    open,
    closed,
    landed: landed.read,
    ...("error" in landed && { landedError: landed.error }),
    pullRequests,
    supertaskCounts,
  };
}

async function readPullRequest(
  ports: BoardPorts,
  url: PullRequestUrl,
): Promise<BoardPullRequest> {
  try {
    const [draft, head, labels] = await Promise.all([
      ports.repoHost.isPullRequestDraft(url),
      ports.repoHost.readPullRequestHead(url),
      ports.repoHost.readPullRequestLabels(url),
    ]);
    const checks = await ports.repoHost.readChecksStatus(url, head);
    return { url, draft, checks, needsRebase: labels.includes(NEEDS_REBASE) };
  } catch (error) {
    return { url, error: errorMessage(error) };
  }
}

function issuesOf(read: ProjectRead, eligible: readonly Ticket[]): BoardIssue[] {
  const parentOf = (parent: IssueNumber | undefined): BoardParent | undefined => {
    if (parent === undefined) {
      return undefined;
    }
    const resolved = [...read.open.issues, ...read.closed.issues].find(
      ({ ticket }) => ticket.number === parent,
    )?.ticket;
    return {
      number: parent,
      ...(resolved !== undefined && { title: resolved.title }),
    };
  };

  const base = (
    ticket: Ticket,
    labels: readonly string[],
    parent: IssueNumber | undefined,
  ) => {
    const shownParent = parentOf(parent);
    const subIssueCounts = read.supertaskCounts.get(ticket.number);
    return {
      number: ticket.number,
      title: ticket.title,
      url: issueUrl(ticket),
      labels,
      kind: ticketKind(ticket),
      supertask: isSupertask(ticket),
      ...(subIssueCounts !== undefined && { subIssueCounts }),
      ...(shownParent !== undefined && { parent: shownParent }),
    };
  };

  const opened = read.open.issues
    .filter(({ ticket }) => !isSummary(ticket))
    .map(({ ticket, labels, parent, openBlockers }: OpenIssue): BoardIssue => {
      const position = eligible.findIndex((candidate) => candidate.number === ticket.number);
      const pullRequest = read.pullRequests.get(ticket.number);
      return {
        ...base(ticket, labels, parent),
        state: "open",
        openBlockers,
        ...(pullRequest !== undefined && { pullRequest }),
        ...(position >= 0 && { queuePosition: position }),
      };
    });

  const done = read.closed.issues
    .filter(({ ticket }) => !isSummary(ticket))
    .map(
      ({ ticket, labels, parent, closedAt }): BoardIssue => ({
        ...base(ticket, labels, parent),
        state: "closed",
        closedAt: closedAt.toISOString(),
      }),
    );

  return [...opened, ...done];
}
