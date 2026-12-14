import type { StandDown } from "./budget-gate.ts";
import { pullRequestResolutionPhrase } from "./close-comment.ts";
import type {
  ConflictSweepChange,
  ConflictSweepAction,
  ConflictSweepOutcome,
  ConflictSweepRefusal,
} from "./conflict-sweep.ts";
import { isBlockingDiscoveryKind, opensBlockingTicket } from "./discovery-routing.ts";
import type { PackageBumpOutcome } from "./package-bump-sweep.ts";
import { triageActionText, type TriageSweepOutcome } from "./triage-sweep.ts";
import type { DiscoveryReport, DiscoveryRouting } from "./discovery-routing.ts";
import { errorMessage } from "./error-message.ts";
import { redactedForPublication, reposNamed, withoutHostPaths } from "./publication.ts";
import { uniformFilesTouchedPhrase } from "./failure-reason.ts";
import type {
  SpecReviewSweepLink,
  SpecReviewSweepOutcome,
  SpecReviewSweepRefusal,
} from "./spec-review-sweep.ts";
import type {
  UniformSyncSweepOutcome,
  UniformSyncSweepResult,
} from "./uniform-sync-sweep.ts";
import type { Discard, HandBackRecord } from "./hand-back.ts";
import { workLocation } from "./hand-back.ts";
import {
  countsAsWork,
  failedOnInfrastructure,
  handedBackFailure,
  ranNothing,
  type AppliedReview,
  type Attempt,
  type BlockedOnExisting,
  type BudgetExhausted,
  type CutOff,
  type Failed,
  type Finished,
  type Handover,
  type Iteration,
  type IterationOutcome,
  type MergeGate,
  type SettledMerge,
  type SettledReady,
  type ChecksRetry,
  type ReadyHold,
  type NotClosed,
  type NotCommented,
  type NotLabelled,
  type NotReadied,
  type NotRetried,
  type PullRequestResolved,
  type Rebased,
  type Reviewed,
  type SpecReviewed,
  type UxReviewed,
  type DesignReviewed,
} from "./iteration-outcome.ts";
import { modelProblem } from "./model-resolution.ts";
import { sizeProblem } from "./size-resolution.ts";
import type { ProjectOutcome, ProjectVerdict } from "./selection.ts";
import type { FreedWorkedTicket } from "./invocation-state.ts";
import type {
  Login,
  ApplyReviewTicket,
  IssueUrl,
  InvocationOutcome as JournaledInvocationOutcome,
  PullRequestLabel,
  PullRequestTicket,
  PullRequestUrl,
  RebaseTicket,
  FailingWorkflow,
  RepoHost,
  RepoSlug,
  ReviewTicket,
  RunFinished,
  Salvaged,
  SpecReviewTicket,
  UxReviewTicket,
  DesignReviewTicket,
  Ticket,
  TokenCount,
  TranscriptPath,
} from "./ports/index.ts";
import {
  GHOST_LOGIN,
  APPLIED_REVIEW_LABEL,
  APPLY_REVIEW_COMMENT,
  NEEDS_REBASE_LABEL,
  READY_FOR_AGENT_LABEL,
  READY_FOR_HUMAN_LABEL,
  READY_FOR_HUMAN_PULL_REQUEST_LABEL,
  REBASE_COMMENT,
  REVIEWED_LABEL,
  isRebaseTicket,
  isReviewTicket,
  localDay,
  localTimeOfMinute,
  repoName,
  ticketReference,
} from "./ports/index.ts";

/**
 * The one write on the tracker that `ports/issue-tracker.ts` deliberately
 * leaves undeclared: publishing the invocation's summary issue. Declared
 * here, beside the summary it publishes, per that port's own note.
 *
 * Every other tracker method writes into a project's repo, named by a ticket
 * it is handed. This one names nothing, because it always lands in the
 * tracker's own repo rather than a project's — the manager reports on itself.
 */
export interface SummaryTracker {
  /** Publishes the summary issue, and answers with where it landed. */
  publishSummary(title: string, body: string): Promise<IssueUrl>;
}

/** How a verdict reads to the developer. A selected project was not skipped. */
function skipReason(verdict: ProjectVerdict): string | undefined {
  switch (verdict) {
    case "paused":
      return "paused";
    case "no-eligible-tickets":
      return "no ready-for-agent tickets";
    case "already-worked-today":
      return "already worked today";
    case "deferred":
      return "outranked this morning";
    case "selected":
      return undefined;
  }
}

/**
 * Names every ticket a scan passed over for being a supertask or blocked,
 * whatever its project's verdict: a project can be selected for one ticket
 * while another in its backlog is passed over, and a backlog that looks full
 * but yields nothing is only explicable if the summary says so.
 */
function passedOverAside(projects: ProjectOutcome[]): string {
  const passedOver = projects.flatMap(({ repo, supertasks, blocked }) => {
    const reasons = [
      ...(supertasks === undefined
        ? []
        : [`${numbers(repo, supertasks)} declared a supertask`]),
      ...(blocked === undefined
        ? []
        : [`${numbers(repo, blocked)} blocked by an open ticket`]),
    ];
    return reasons.length > 0 ? [`${repo} (${reasons.join("; ")})`] : [];
  });
  return passedOver.length > 0 ? ` Passed over ${passedOver.join(", ")}.` : "";
}

/** Tickets as the summary names them: `owner/repo#1, owner/repo#2`. */
function numbers(repo: RepoSlug, tickets: Ticket[]): string {
  return tickets.map((ticket) => `${repo}#${ticket.number}`).join(", ");
}

/**
 * Names every ticket a scan found with an open sub-issue that is not a pull
 * request ticket, yet no supertask label — reported, not skipped, so a
 * container an agent could otherwise pick up and implement as ordinary work
 * still gets a developer's attention.
 */
function missingSupertaskLabelAside(projects: ProjectOutcome[]): string {
  const flagged = projects.flatMap(({ repo, missingSupertaskLabel }) =>
    missingSupertaskLabel === undefined
      ? []
      : [`${repo} (${numbers(repo, missingSupertaskLabel)})`],
  );
  return flagged.length > 0
    ? ` Check for a missed supertask label: ${flagged.join(", ")}.`
    : "";
}

/**
 * One project's conflict sweep activity, built across every sweep the
 * invocation ran before a selection. A label or unlabel met by several
 * sweeps for the same pull request appears once under its action in
 * `changes`, and the same refusal appears once in `refusals` — except an
 * `"unsettled"` one, which a later sweep reading that pull request as settled
 * drops from `refusals` completely, as the pull request is no longer
 * unsettled. A repeat
 * sweep finding the pull request already in the shape it would put it is
 * the same fact stated twice, not two events. A `/rebase` post is different:
 * a pull request whose rebase ticket has closed can be posted on again in
 * the same invocation, and each post opens its own ticket, so `commented`
 * keeps every one, unfiltered — a pull request posted on twice appears in it
 * twice. Built by {@link conflictSweepProjects}, and read by
 * both the summary line's short aside and the body's own section, so the two
 * never drift apart on what counts as "changed" or "refused".
 */
interface ConflictSweepProject {
  repo: RepoSlug;
  changes: Map<GroupedChangeAction, PullRequestUrl[]>;
  commented: PullRequestUrl[];
  refusals: ConflictSweepRefusal[];
}

/** A {@link ConflictSweepChange} action grouped and deduplicated by url, unlike `commented`, which is kept post by post. */
type GroupedChangeAction = Exclude<ConflictSweepChange["action"], "commented">;

/**
 * The past participle {@link ConflictSweepChange} names its action by, in the
 * phrase {@link conflictSweepSection} renders for it, for every action
 * `changes` groups by url — `commented` renders one bullet per post instead,
 * so it is named apart from this. Keyed the same way `CHANGED` in
 * `conflict-sweep.ts` keys its own vocabulary, for these two: one place per
 * grouped action, so adding a third means adding one line here rather than a
 * new branch in every renderer.
 */
const CHANGE_PHRASE: Record<GroupedChangeAction, (urls: string) => string> = {
  labelled: (urls) => `labelled ${NEEDS_REBASE_LABEL} on ${urls}`,
  unlabelled: (urls) => `removed ${NEEDS_REBASE_LABEL} from ${urls}`,
};

/** The order {@link conflictSweepSection} renders a project's grouped change bullets in, ahead of its `commented` bullets. */
const CHANGE_ORDER: GroupedChangeAction[] = ["labelled", "unlabelled"];

/**
 * The key a labelled or unlabelled change is deduplicated by: the pull
 * request and action it names. Takes the grouped action apart from the full
 * change so `commented`, which is never deduplicated, cannot be passed here.
 */
function conflictSweepChangeKey(
  repo: RepoSlug,
  action: GroupedChangeAction,
  pullRequest: PullRequestUrl,
): string {
  return `${repo}|${action}|${pullRequest}`;
}

/** The key a refusal is deduplicated by: what it names, since a `"list"` refusal names no pull request. */
function conflictSweepRefusalKey(
  repo: RepoSlug,
  action: ConflictSweepAction,
  pullRequest?: PullRequestUrl,
): string {
  return action === "list" ? `${repo}|list` : `${repo}|${action}|${pullRequest}`;
}

/**
 * Every conflict sweep outcome of the invocation, grouped by project and
 * deduplicated the way `CONTEXT.md`'s "Conflict sweep" and ADR 0007 describe:
 * one invocation sweeps before every selection, so the same pull request
 * labelled or unlabelled, or the same refusal, can be met by several sweeps
 * and is reported once. A `/rebase` post is kept apart from that rule: a
 * pull request can be posted on more than once in the same invocation, each
 * post opening its own ticket, so every `commented` change is kept, not
 * deduplicated. A project with nothing changed and nothing refused is left
 * out entirely.
 */
function conflictSweepProjects(
  conflictSweeps: ConflictSweepOutcome[],
): ConflictSweepProject[] {
  const projects = new Map<RepoSlug, ConflictSweepProject>();
  const seenChanges = new Set<string>();
  const refusals = new Map<RepoSlug, Map<string, ConflictSweepRefusal>>();

  for (const outcome of conflictSweeps) {
    let project = projects.get(outcome.repo);
    if (project === undefined) {
      project = { repo: outcome.repo, changes: new Map(), commented: [], refusals: [] };
      projects.set(outcome.repo, project);
      refusals.set(outcome.repo, new Map());
    }
    const seenRefusals = refusals.get(outcome.repo)!;

    for (const change of outcome.changes) {
      if (change.action === "commented") {
        project.commented.push(change.pullRequest);
        continue;
      }
      const key = conflictSweepChangeKey(outcome.repo, change.action, change.pullRequest);
      if (seenChanges.has(key)) {
        continue;
      }
      seenChanges.add(key);
      const urls = project.changes.get(change.action) ?? [];
      urls.push(change.pullRequest);
      project.changes.set(change.action, urls);
    }

    for (const url of outcome.settled) {
      seenRefusals.delete(conflictSweepRefusalKey(outcome.repo, "unsettled", url));
    }

    for (const refusal of outcome.refusals) {
      const key = conflictSweepRefusalKey(
        outcome.repo,
        refusal.action,
        refusal.action === "list" ? undefined : refusal.pullRequest,
      );
      if (!seenRefusals.has(key)) {
        seenRefusals.set(key, refusal);
      }
    }
  }

  for (const project of projects.values()) {
    project.refusals = [...refusals.get(project.repo)!.values()];
  }

  return [...projects.values()].filter(
    (project) =>
      project.changes.size > 0 || project.commented.length > 0 || project.refusals.length > 0,
  );
}

/**
 * The summary line's own short aside on conflict sweeps: present only when a
 * sweep posted {@link REBASE_COMMENT} or was refused something — the cases
 * that need the developer's eye, per ADR 0007's "Best effort" bullet. A
 * label added or removed stays in the body alone.
 */
function conflictSweepAside(conflictSweeps: ConflictSweepOutcome[]): string {
  const flagged = conflictSweepProjects(conflictSweeps).flatMap((project) => {
    const commented = project.commented.length;
    const bits = [
      ...(commented > 0
        ? [`posted ${REBASE_COMMENT} ${commented === 1 ? "once" : `${commented} times`}`]
        : []),
      ...(project.refusals.length > 0
        ? [`refused ${project.refusals.length === 1 ? "once" : `${project.refusals.length} times`}`]
        : []),
    ];
    return bits.length > 0 ? [`${project.repo} (${bits.join("; ")})`] : [];
  });
  return flagged.length > 0 ? `Conflict sweep: ${flagged.join(", ")}.` : "";
}

/**
 * An error or reason, trimmed of trailing whitespace and then of at most one
 * trailing `.` it already ends with. Every call site interpolates this
 * either right before punctuation of its own, mid-sentence before more text,
 * or at the end of a bullet joined with others by `\n`; an error that
 * already ends in a period would otherwise read as `..` next to that
 * punctuation, and one ending in a newline would otherwise break the line
 * ahead of the rest of the sentence, or split a bullet list in two. Strips
 * only one trailing `.`, not a whole run, so a reason ending in an ellipsis
 * keeps it.
 */
function withoutTrailingStop(text: string): string {
  return text.trim().replace(/\.$/, "");
}

export type InvocationOutcome =
  /** No registered project had an eligible ticket. A quiet morning. */
  | "dry-queue"
  /** There was work, and the budget gate refused to start it. */
  | "stood-down"
  /** An iteration landed something. */
  | "work-selected"
  /**
   * At least one iteration failed on infrastructure or at the provider, and
   * any others were limit refusals or hand-backs; none left a salvage
   * branch or filed a discovery. Something could have landed and nothing
   * did, so it follows the once-a-day rule of a quiet morning rather than
   * `work-selected`'s.
   */
  | "nothing-landed"
  /**
   * The loop's own plumbing broke before it could finish — a registry that
   * would not parse, or a port that could not be reached before a single
   * iteration ran. Distinct from a run that gave up or an infrastructure
   * failure inside one iteration, both of which are reported as normal
   * iterations; this is the invocation itself never getting that far.
   */
  | "invocation-failed";

/**
 * Kept assignable to the store port's own copy of this union: a variant
 * added here without being added to `ports/journal.ts`'s `InvocationOutcome`
 * fails the default below, rather than surfacing later as a runtime parse
 * error when the journal tries to read back an outcome it does not
 * recognise. Exported only so `noUnusedLocals` doesn't flag it; nothing
 * outside this module has a reason to reference it.
 */
export type OutcomeStaysInSyncWithJournal<
  T extends JournaledInvocationOutcome = InvocationOutcome,
> = T;

/**
 * A summary the invocation composed but could not publish: why, and the body
 * it had already put together. Carried as its own field rather than only
 * folded into `message`'s prose, so the entry point can write the body down
 * and the journal can record why — the one write meant to report the morning
 * is not allowed to be the one that loses its account of itself.
 */
export interface SummaryFailure {
  reason: string;
  body: string;
}

/** The gate's refusal, and the project it turned away. */
export interface GateStandDown extends StandDown {
  /** The project that was ready to work when the gate refused. */
  refused: RepoSlug;
}

/**
 * A stand-down the gate never saw coming: a limit refusal. The allowance the
 * gate measures against is only the developer's declaration of the provider
 * limit, so the gate can say go while the provider says no — and every run
 * after the first refusal would be refused the same way.
 */
export interface ProviderLimitStandDown {
  reason: "provider-limit";
  /** What the provider said, reset time included, word for word. */
  limitRefusal: string;
  /** The ticket whose run it refused. */
  ticket: Ticket;
  /**
   * Whether `ticket` was handed back for a blocking discovery its run filed
   * before the provider refused it, rather than left eligible exactly as it
   * was — per CONTEXT.md's "Discovery", true only when the hand-back landed.
   */
  handedBack: boolean;
}

/**
 * A stand-down the gate never saw coming either: a provider failure — down,
 * overloaded or unreachable. As `ProviderLimitStandDown`, every run after the
 * first would be stopped the same way.
 */
export interface ProviderFailureStandDown {
  reason: "provider-failure";
  /** What the CLI said, word for word. */
  providerFailure: string;
  /** The ticket whose run it stopped. */
  ticket: Ticket;
  /** As `ProviderLimitStandDown.handedBack`. */
  handedBack: boolean;
}

/**
 * A stand-down the developer asked for, by stopping the invocation by hand.
 * Nothing about the budget or any ticket: every ticket not yet started is left
 * exactly as it was.
 */
export interface DeveloperStandDown {
  reason: "stopped";
}

/** Why an invocation stood down: the gate refused, the provider did, or the developer stopped it. */
export type InvocationStandDown =
  | GateStandDown
  | ProviderLimitStandDown
  | ProviderFailureStandDown
  | DeveloperStandDown;

/** A workflow of `repo` whose latest run on the default branch failed, and the run's page. */
export type ProjectFailingWorkflow = FailingWorkflow & { repo: RepoSlug };

/**
 * What a sweep has to say in the summary, each part
 * absent when it has nothing to say: `aside` closes the summary line (the line
 * adds the separating space), `section` is a body section, and `waiting` are bullets for the
 * body's "Waiting on you" section.
 */
export interface SweepReport {
  aside?: string;
  section?: string;
  waiting?: string[];
  /**
   * How the report reads in public, for a report rendered from outcomes. Not
   * enumerable, so a report compares as the text it carries. A report
   * without it is withheld from the published summary.
   */
  redaction?: SweepRedaction;
}

/** What a sweep report needs to be re-rendered for a public reader. */
interface SweepRedaction {
  /** Every project the report's outcomes name. */
  repos: Set<RepoSlug>;
  /** The report rendered from its outcomes with a private project's detail withheld. */
  publicly(isPrivate: (repo: RepoSlug) => boolean): SweepReport;
}

/**
 * `render`'s report of `outcomes`, carrying how to render the same outcomes
 * for a public reader — see {@link SweepReport.redaction}.
 */
function renderedFrom<T>(outcomes: T, render: (outcomes: T) => SweepReport): SweepReport {
  const report = render(outcomes);
  const redaction: SweepRedaction = {
    repos: reposNamed(outcomes),
    publicly: (isPrivate) => render(redactedForPublication(outcomes, isPrivate)),
  };
  Object.defineProperty(report, "redaction", { value: redaction, enumerable: false });
  return report;
}

/**
 * Everything the summary is built from: the outcome of every registered
 * project, every attempt this invocation made, why it stood down, if it did,
 * and whether the invocation itself broke before finishing. One type rather
 * than four parameters, since `summaryLine` and `summaryBody` both need
 * exactly these facts and nothing else.
 */
export interface SummaryFacts {
  projects: ProjectOutcome[];
  iterations: IterationOutcome[];
  standDown: InvocationStandDown | undefined;
  invocationFailure: string | undefined;
  /** What each sweep reports for the summary, in the order the summary reads them. */
  sweepReports: SweepReport[];
  /** Every ticket freed because a dead in-flight invocation had recorded it. */
  freedFromDeadInvocation: FreedWorkedTicket[];
  /**
   * Git's reason the manager home's self-update pull failed, when the failing
   * streak it belongs to has not yet been announced. Absent when the last
   * pull succeeded or this streak was already told.
   */
  selfUpdateFailure?: string | undefined;
}

/**
 * The summary in one line: the invocation's `message`, and the body's
 * opening. An invocation failure returns before the skipped, passed-over,
 * missing-label and conflict-sweep asides are built, same as it always has:
 * none of them appear on this line when the invocation itself didn't finish.
 */
export function summaryLine(facts: SummaryFacts): string {
  if (facts.invocationFailure !== undefined) {
    return `The invocation did not finish: ${withoutTrailingStop(facts.invocationFailure)}.`;
  }

  const { projects, iterations, standDown } = facts;
  const skipped = projects.flatMap((project) => {
    const reason = skipReason(project.verdict);
    return reason === undefined ? [] : [`${project.repo} (${reason})`];
  });

  const passedOver = passedOverAside(projects);
  const missingLabel = missingSupertaskLabelAside(projects);
  const sweepAsides = facts.sweepReports.map((report) => (report.aside === undefined ? "" : ` ${report.aside}`)).join("");
  const aside = `${skipped.length > 0 ? ` Skipped ${skipped.join(", ")}.` : ""}${passedOver}${missingLabel}${sweepAsides}`;

  if (iterations.length > 0) {
    // A stand-down after the morning had already done some good is said after
    // what was worked, since the developer still needs both.
    const worked = iterations.map(describeIteration).join(" ");
    const stopped =
      standDown === undefined
        ? ""
        : ` Stood down after that: ${whyStoodDown(standDown, "next")}`;
    return `${worked}${stopped}${aside}`;
  }
  // The gate refused before a single run this morning: there is work waiting,
  // named by the project the gate turned away, but none of it ran.
  if (standDown !== undefined) {
    return `Stood down: ${whyStoodDown(standDown, "first")}${aside}`;
  }
  if (skipped.length === 0) {
    return "Nothing to do: no projects registered. Add one to registry.json (see README).";
  }
  return `Nothing to do: skipped ${skipped.join(", ")}.${passedOver}${missingLabel}${sweepAsides}`;
}

/**
 * Why the invocation stood down, and what that left waiting. The gate names
 * the project it turned away and when the window resets. A limit refusal
 * names the ticket it refused and quotes what the provider said: still
 * eligible and due to come round again, unless its run also filed a blocking
 * discovery, in which case it says the ticket was handed back instead — see
 * CONTEXT.md's "Discovery". A provider failure says the same, as a limit
 * refusal. A developer's stop names nothing: they already know why.
 *
 * `when` is whether any run came before the stand-down, which only changes
 * how the gate's refused project, or a developer's stop, is introduced.
 */
function whyStoodDown(
  standDown: InvocationStandDown,
  when: "first" | "next",
): string {
  if (standDown.reason === "stopped") {
    return when === "next"
      ? "stopped by hand, so nothing further started."
      : "stopped by hand before any run started.";
  }
  if (standDown.reason === "provider-limit" || standDown.reason === "provider-failure") {
    const { ticket, handedBack } = standDown;
    const said =
      standDown.reason === "provider-limit"
        ? withoutTrailingStop(standDown.limitRefusal)
        : `a provider failure stopped it: ${withoutTrailingStop(standDown.providerFailure)}`;
    const ticketNote = handedBack
      ? `${ticket.repo}#${ticket.number} was handed back for the blocking discovery it filed.`
      : `${ticket.repo}#${ticket.number} is still ${READY_FOR_AGENT_LABEL} and will come round again.`;
    return `${said}. ${ticketNote}`;
  }
  const ready =
    when === "next" ? "was ready to work next" : "was ready to work";
  return `${standDownReason(standDown)}. ${standDown.refused} ${ready}; the window resets ${standDown.resetsAt.toISOString()}.`;
}

/** What every summary issue's title starts with — how a reader of the tracker tells one from a ticket. */
export const SUMMARY_TITLE_PREFIX = "Morning loop summary";

/**
 * The summary issue's title: dated to the local day, with the local time to
 * the minute beside it, so a firing every 15 minutes still reads in order rather
 * than several summaries sharing one indistinguishable title.
 */
export function summaryTitle(startedAt: Date): string {
  return `${SUMMARY_TITLE_PREFIX} — ${localDay(startedAt)} ${localTimeOfMinute(startedAt)}`;
}

/**
 * `startedAt` as the filename a kept summary is written under: the same
 * local day and time to the minute as its title, so a developer finding it
 * in the manager home does not have to do offset arithmetic to match it back
 * to the morning it came from. The colon is filesystem-unsafe, so it is
 * swapped for a dash.
 */
export function summaryFileName(startedAt: Date): string {
  return `summary-${localDay(startedAt)}T${localTimeOfMinute(startedAt).replace(":", "-")}.txt`;
}


/**
 * The summary issue's body: CONTEXT.md's "Summary" entry, written out in
 * full. `message` stays the one line a terminal or a trigger's own log wants;
 * this is the fuller account — every attempt with its cost, and what is now
 * waiting on the developer — the issue itself carries. `line` is passed in
 * rather than recomputed from `facts`: `composeInvocationReport` composes it
 * once and threads it through to both `message` and this body, and it reads
 * the same either way.
 */
export function summaryBody(facts: SummaryFacts, line: string): string {
  return [
    line,
    facts.iterations.length === 0
      ? undefined
      : attemptsSection(facts.iterations),
    waitingSection(
      facts.iterations,
      facts.projects,
      facts.sweepReports.flatMap((report) => report.waiting ?? []),
      facts.selfUpdateFailure,
    ),
    discoveriesSection(facts.iterations),
    ...facts.sweepReports.map((report) => report.section),
    freedFromDeadInvocationSection(facts.freedFromDeadInvocation),
  ]
    .filter((section): section is string => section !== undefined)
    .join("\n\n");
}

/** What one invocation did. The summary issue is written from this. */
export interface InvocationReport {
  /** When the invocation started. */
  startedAt: Date;
  outcome: InvocationOutcome;
  /**
   * Every registered project, in registry order, with why it was skipped —
   * or, once it has been, that it was selected, which then sticks for the
   * rest of the invocation even on a later iteration that finds nothing left
   * of its backlog to select. What each one was actually worked on is in
   * `iterations`; this says only whether its turn came at all.
   */
  projects: ProjectOutcome[];
  /**
   * Every iteration the invocation made, in the order they started — not the
   * order they finished, since several can be in progress at once. Empty on a morning
   * that ran nothing — a dry queue, or a gate that refused before the first
   * run.
   */
  iterations: IterationOutcome[];
  /** Every ticket freed because a dead in-flight invocation had recorded it. */
  freed: FreedWorkedTicket[];
  /**
   * Why the invocation stood down, absent when it never did: the gate
   * refusing, before the first run of the morning or between two later ones,
   * the provider limit refusing a run that had already started, or the
   * developer stopping it by hand. Whichever, it is why the invocation stopped rather than having simply run
   * out of work.
   */
  standDown?: InvocationStandDown;
  /**
   * Where a published summary landed. Absent when none published this
   * invocation, or the publish failed.
   */
  summaryLocation?: IssueUrl;
  /**
   * The composed summary, kept because it could not be published. Absent
   * when one published, or none was composed this invocation.
   */
  summaryFailure?: SummaryFailure;
  /**
   * See CONTEXT.md's "Needs attention". The entry point
   * (`bin/morning-run.ts`) reads this field rather than working the same
   * rule out for itself.
   */
  needsAttention: boolean;
  /** One line, suitable for printing to a terminal or into the summary issue. */
  message: string;
}

/**
 * Whether a run left a branch in the project checkout — kept because git
 * refused to delete it, or salvaged on purpose per CONTEXT.md's "Salvage" —
 * or filed a discovery, either of which the summary has to name. False for a
 * `none` or `discarded` discard with nothing filed, however many tokens the
 * run spent.
 */
function leftSomethingToName(run: {
  discard: Discard;
  discoveryReport?: DiscoveryReport;
}): boolean {
  return (
    run.discard.kind === "kept" ||
    run.discard.kind === "salvaged" ||
    (run.discoveryReport?.routing.filed.length ?? 0) > 0
  );
}

/**
 * Whether `iteration` landed something: it counts as work, and is not an
 * infrastructure failure or a provider failure that left no salvage branch
 * and filed no discovery. Narrower than `countsAsWork`, which asks whether a
 * run was attempted at all. A switch on every kind, so an iteration kind
 * added later has to say whether it lands something.
 */
function landedSomething(iteration: IterationOutcome): boolean {
  if (!countsAsWork(iteration)) {
    return false;
  }
  switch (iteration.kind) {
    case "failed":
      return (
        iteration.failure.kind !== "infrastructure" ||
        iteration.failure.salvage !== undefined
      );
    case "provider-failed":
      return leftSomethingToName(iteration);
    case "finished":
    case "reviewed":
    case "applied-review":
    case "rebased":
    case "spec-reviewed":
    case "ux-reviewed":
    case "design-reviewed":
    case "pull-request-resolved":
    case "budget-exhausted":
    case "discovery-blocked":
    case "blocked-on-existing":
    case "limit-refused":
      return true;
  }
}

/**
 * What this invocation came to: whether it landed something, attempted
 * something and landed nothing, stood down — before or after working
 * something — ran into nothing to do, or never finished at all.
 *
 * A ticket handed back ahead of the gate — for its model or size labels —
 * was never run, and neither was a run the provider limit refused, so
 * neither counts as work when the morning then stood down: a stand-down that
 * ran nothing reads as one, whatever was handed back or refused before it.
 * Without a stand-down, a hand-back or a limit refusal on its own is still
 * work an iteration selected, and always publishes; beside an infrastructure
 * or provider failure it is only part of an invocation where nothing landed,
 * and publishes once a day with it — CONTEXT.md's "Summary". A limit refusal that also filed a blocking discovery is a
 * `discovery-blocked` iteration instead, and does count: the discovery needs
 * the developer.
 */
function outcomeOf(facts: SummaryFacts): InvocationOutcome {
  if (facts.invocationFailure !== undefined) {
    return "invocation-failed";
  }
  if (facts.iterations.some(landedSomething)) {
    return "work-selected";
  }
  if (facts.iterations.some(countsAsWork)) {
    return "nothing-landed";
  }
  if (facts.standDown !== undefined) {
    return "stood-down";
  }
  return facts.iterations.length > 0 ? "work-selected" : "dry-queue";
}

/** {@link InvocationReport.needsAttention}, per CONTEXT.md's "Needs attention". */
function needsAttention(
  outcome: InvocationOutcome,
  iterations: IterationOutcome[],
  summaryFailure: SummaryFailure | undefined,
): boolean {
  return (
    outcome === "invocation-failed" ||
    iterations.some(failedOnInfrastructure) ||
    summaryFailure !== undefined
  );
}

/**
 * What {@link composeInvocationReport} needs beyond the facts themselves:
 * when the invocation started, and whether a summary has already been
 * announced today — the one thing about publishing that is the caller's to
 * know, since it turns on the state document rather than on anything the
 * facts of this invocation alone say.
 */
export interface InvocationReportInputs {
  startedAt: Date;
  facts: SummaryFacts;
  /** Where each project's visibility is read from, so the published summary says no more of a private one than is public. */
  repoHost: Pick<RepoHost, "visibilityOf">;
  alreadyAnnouncedToday: boolean;
}

/**
 * Whether a limit refusal left something for the summary to name, per
 * {@link leftSomethingToName}. The discovery is an advisory one, the only
 * kind a limit refusal can file since a blocking one hands the ticket back
 * instead and makes this a `DiscoveryBlocked` iteration.
 */
function limitRefusalLeftSomethingToName(iteration: IterationOutcome): boolean {
  if (iteration.kind !== "limit-refused") {
    return false;
  }
  return leftSomethingToName(iteration);
}

/**
 * What an invocation came to, from its own facts alone: the outcome, the
 * one-line message, whether the developer's setup needs attention, and —
 * published here, the summary module's own last step — where the summary
 * issue landed, or the summary a failed publish left composed but homeless.
 *
 * Composes the line once and reuses it for both `message` and, when
 * publishing, the issue body.
 *
 * An invocation that landed something, freed a ticket a dead invocation had
 * recorded, carries an unannounced self-update failure, or had a limit
 * refusal that left a branch behind or filed a discovery, always publishes — a freed ticket nobody else will mention must
 * be named somewhere, never only erased from the state document; a branch
 * left in the checkout, or a discovery filed, must reach the developer today
 * rather than wait a day. A quiet or broken one publishes only when today has
 * not already been announced, per CONTEXT.md's "Summary" — a loop firing
 * every 15 minutes still reports one quiet or broken morning rather than up to
 * ninety-six.
 */
export async function composeInvocationReport(
  tracker: SummaryTracker,
  { startedAt, facts, repoHost, alreadyAnnouncedToday }: InvocationReportInputs,
): Promise<InvocationReport> {
  const outcome = outcomeOf(facts);
  const line = summaryLine(facts);

  let summaryLocation: IssueUrl | undefined;
  let summaryFailure: SummaryFailure | undefined;
  let published = false;
  if (
    outcome === "work-selected" ||
    facts.freedFromDeadInvocation.length > 0 ||
    facts.selfUpdateFailure !== undefined ||
    facts.iterations.some(limitRefusalLeftSomethingToName) ||
    !alreadyAnnouncedToday
  ) {
    published = true;
    const body = summaryBody(facts, line);
    const publishedBody = await publicBody(facts, repoHost);
    // Never thrown: a summary issue that could not be written must not cost
    // the developer the account of everything else the invocation did — said
    // in `message`, and kept whole in `summaryFailure`, the same way a
    // tracker that refuses `handBack` is said rather than thrown.
    try {
      summaryLocation = await tracker.publishSummary(
        summaryTitle(startedAt),
        publishedBody,
      );
    } catch (error: unknown) {
      summaryFailure = { reason: errorMessage(error), body };
    }
  }

  return {
    startedAt,
    outcome,
    projects: facts.projects,
    iterations: facts.iterations,
    freed: facts.freedFromDeadInvocation,
    ...(facts.standDown !== undefined && { standDown: facts.standDown }),
    ...(summaryLocation !== undefined && { summaryLocation }),
    ...(summaryFailure !== undefined && { summaryFailure }),
    needsAttention: needsAttention(outcome, facts.iterations, summaryFailure),
    message: !published
      ? `${line} Today is already announced, so no summary was published.`
      : summaryFailure === undefined
        ? line
        : `${line} The summary issue could not be published: ${summaryFailure.reason}.`,
  };
}

/**
 * The body the summary issue carries, which anyone who can read the manager
 * repo can read: the kept body, with a private project's titles, branches and
 * error text withheld, and no host path for any project. A project whose
 * visibility the host would not say is private.
 */
async function publicBody(
  facts: SummaryFacts,
  repoHost: Pick<RepoHost, "visibilityOf">,
): Promise<string> {
  const publicRepos = new Set<RepoSlug>();
  await Promise.all(
    [...reposNamed(facts), ...facts.sweepReports.flatMap((report) => [...(report.redaction?.repos ?? [])])].map(async (repo) => {
      if ((await repoHost.visibilityOf(repo).catch(() => "private")) === "public") {
        publicRepos.add(repo);
      }
    }),
  );
  const isPrivate = (repo: RepoSlug): boolean => !publicRepos.has(repo);
  const redacted: SummaryFacts = {
    ...redactedForPublication(facts, isPrivate),
    sweepReports: facts.sweepReports.flatMap((report) => (report.redaction === undefined ? [] : [report.redaction.publicly(isPrivate)])),
  };
  return withoutHostPaths(summaryBody(redacted, summaryLine(redacted)));
}

/**
 * `iteration`'s own `DiscoveryReport`, for every kind that can carry one.
 * `undefined` for a kind that never routes discoveries at all, or one whose
 * run filed and dropped nothing.
 */
export function discoveryReportOf(iteration: Iteration): DiscoveryReport | undefined {
  switch (iteration.kind) {
    case "discovery-blocked":
    case "blocked-on-existing":
    case "finished":
    case "failed":
    case "reviewed":
    case "applied-review":
    case "rebased":
    case "spec-reviewed":
    case "ux-reviewed":
    case "design-reviewed":
    case "limit-refused":
    case "provider-failed":
      return iteration.discoveryReport;
    case "budget-exhausted":
    case "pull-request-resolved":
      return undefined;
  }
}

/**
 * Every discovery a run filed, dropped or was refused, per CONTEXT.md's
 * "Discovery" and "Dropped discovery" — so nothing a run filed under
 * `/discoveries` disappears silently, whether it landed, was capped, was not
 * valid JSON or named an unknown kind, or the tracker refused to write it.
 * `undefined` when no iteration this invocation made carries anything to say,
 * so the section is absent entirely on a morning with no discoveries.
 */
function discoveriesSection(iterations: IterationOutcome[]): string | undefined {
  const lines = iterations.flatMap((iteration) => {
    const report = discoveryReportOf(iteration);
    return report === undefined ? [] : discoveryLines(iteration, report);
  });
  return lines.length === 0 ? undefined : ["## Discoveries", ...lines].join("\n");
}

/**
 * The discovered ticket a filed discovery named, as the developer reads it:
 * its number, plus `ready-for-agent` when it was opened from a Ready
 * discovery. Shared by {@link discoveryLines} and
 * {@link blockingDiscoveryPhrases} so the two lines a ready ticket appears on
 * cannot drift apart.
 */
function discoveredTicketRef(ticket: Ticket): string {
  return `${ticketReference(ticket)}${ticket.readyDiscovery === true ? `, ${READY_FOR_AGENT_LABEL}` : ""}`;
}

/**
 * One bullet per advisory discovery `routing` filed — naming the ticket a
 * comment landed on, or the discovered ticket a suggestion opened — plus one
 * for a positive count of suggestions the cap dropped, one for a positive
 * count of files `/discoveries` dropped for not being valid JSON or naming an
 * unknown kind, and one per refused write, blocking or advisory alike. A
 * discovery that still blocks its run — `isBlockingFiledDiscovery` — is
 * always filed by a `discovery-blocked` iteration instead — routing hands any
 * other kind's run back as one instead of leaving it its own kind, per
 * CONTEXT.md's "Discovery" — so it has its own kind and outcome said instead
 * by that iteration's own line and Waiting-on-you entry, and is left out
 * here. Every other iteration reaching this function carries only discoveries
 * that did not block it — advisory ones, and a prerequisite that named an
 * already-ticketed, still-open issue and blocked it directly instead of
 * opening a new one, listed here the same way regardless of kind. Alongside a
 * refused write, either way, only what happened to the write itself is said.
 * A discovered ticket opened from a **Ready discovery**, and so born
 * `ready-for-agent`, says so, so the developer reading this line can tell it
 * skipped their triage.
 */
function discoveryLines(
  iteration: { repo: RepoSlug; ticket: Ticket },
  { routing, crossTarget }: DiscoveryReport,
): string[] {
  const who = `${iteration.repo}#${iteration.ticket.number}`;
  const landedOn =
    ticketReference(crossTarget ?? iteration.ticket);
  const filed = routing.filed.flatMap((filed) => {
    if (filed.action === "blocked-on-existing") {
      // Did not block — `isBlockingFiledDiscovery` says so — but it opened no
      // ticket and posted no plain comment either: `fileDiscovery` already
      // named the blocker in its own. Left out when another discovery in the
      // same `routing` did block, though: that made this a `discovery-blocked`
      // iteration, whose own line already names it — `blockingDiscoveryPhrases`
      // reads this same `routing` there — so the two must not both say it.
      if (routing.blocking.length > 0) {
        return [];
      }
      return [
        `- ${who}: blocked ${landedOn} on ${ticketReference(filed.blocker)} — ${filed.discovery.kind}, "${filed.discovery.title}"`,
      ];
    }
    if (isBlockingDiscoveryKind(filed.discovery.kind)) {
      return [];
    }
    const where =
      filed.action === "discovered-ticket"
        ? `opened ${discoveredTicketRef(filed.ticket)}`
        : `commented on ${landedOn}`;
    return [`- ${who}: ${where} — ${filed.discovery.kind}, "${filed.discovery.title}"`];
  });
  const droppedSuggestions =
    routing.suggestionsDropped === 0
      ? []
      : [
          `- ${who}: dropped ${routing.suggestionsDropped === 1 ? "1 suggestion" : `${routing.suggestionsDropped} suggestions`} past the one already filed`,
        ];
  const droppedFiles =
    routing.discoveriesDropped === 0
      ? []
      : [
          `- ${who}: dropped ${routing.discoveriesDropped === 1 ? "1 file" : `${routing.discoveriesDropped} files`} under /discoveries — not valid JSON, or naming an unknown kind`,
        ];
  const refused = routing.refused.map(
    (refused) =>
      `- ${who}: could not file a ${refused.discovery.kind} ("${refused.discovery.title}"): ${withoutTrailingStop(refused.reason)}`,
  );
  return [...filed, ...droppedSuggestions, ...droppedFiles, ...refused];
}

/**
 * One bullet per ticket freed because a dead in-flight invocation had
 * recorded it as worked today — CONTEXT.md's "Freed". Names the invocation
 * each freed ticket came from, by its opened-at instant and pid. `undefined`
 * when nothing was freed this way.
 */
function freedFromDeadInvocationSection(
  freed: FreedWorkedTicket[],
): string | undefined {
  if (freed.length === 0) {
    return undefined;
  }
  const lines = freed.map(
    ({ ticket, invocation }) =>
      `- ${ticket.repo}#${ticket.number}: freed — recorded by the invocation opened ${localDay(invocation.openedAt)} ${localTimeOfMinute(invocation.openedAt)} by process ${invocation.process}, never closed`,
  );
  return ["## Freed from a dead invocation", ...lines].join("\n");
}

/**
 * One bullet per project's conflict sweep activity: a pull request labelled
 * {@link NEEDS_REBASE_LABEL}, one that had it removed — each once, however
 * many sweeps met it — one per {@link REBASE_COMMENT} post, one bullet per
 * post rather than grouped, since two posts on the same pull request are two
 * distinct events in one invocation, and a refusal naming what it was trying
 * and the error, per `conflictSweepProjects`. `undefined` when no sweep this
 * invocation changed or was refused anything, so the section is absent
 * entirely — pinned byte-for-byte by the test "renders nothing extra, byte
 * for byte, when no sweep changed or refused anything" in `summary.test.ts`.
 */
function conflictSweepSection(
  conflictSweeps: ConflictSweepOutcome[],
): string | undefined {
  const projects = conflictSweepProjects(conflictSweeps);
  if (projects.length === 0) {
    return undefined;
  }
  const lines = projects.flatMap((project) => [
    ...CHANGE_ORDER.flatMap((action) => {
      const urls = project.changes.get(action);
      return urls === undefined
        ? []
        : [`- ${project.repo}: ${CHANGE_PHRASE[action](urls.join(", "))}`];
    }),
    ...project.commented.map(
      (pullRequest) => `- ${project.repo}: posted ${REBASE_COMMENT} on ${pullRequest}`,
    ),
    ...project.refusals.map((refusal) => conflictSweepRefusalLine(project.repo, refusal)),
  ]);
  return ["## Conflict sweeps", ...lines].join("\n");
}

/** One refusal a conflict sweep met, naming what it was trying and the error. */
function conflictSweepRefusalLine(
  repo: RepoSlug,
  refusal: ConflictSweepRefusal,
): string {
  const error = withoutTrailingStop(refusal.error);
  switch (refusal.action) {
    case "list":
      return `- ${repo}: could not list its open pull requests: ${error}`;
    case "read":
    case "unsettled":
      return `- ${repo}: could not check ${refusal.pullRequest}'s mergeability: ${error}`;
    case "label":
      return `- ${repo}: could not label ${refusal.pullRequest} ${NEEDS_REBASE_LABEL}: ${error}`;
    case "unlabel":
      return `- ${repo}: could not remove ${NEEDS_REBASE_LABEL} from ${refusal.pullRequest}: ${error}`;
    case "comment":
      return `- ${repo}: could not post ${REBASE_COMMENT} on ${refusal.pullRequest}: ${error}`;
  }
}

/** The key a spec review sweep refusal is deduplicated by: the project and the supertask it names. */
function specReviewSweepRefusalKey(
  repo: RepoSlug,
  refusal: SpecReviewSweepRefusal,
): string {
  return `${repo}|${refusal.supertask.number}`;
}

/** The key a spec review sweep link is deduplicated by: the project, the supertask and the spec review it was linked to. */
function specReviewSweepLinkKey(repo: RepoSlug, link: SpecReviewSweepLink): string {
  return `${repo}|${link.supertask.number}|${link.specReview.number}`;
}

/**
 * One project's spec review sweep activity, grouped across every sweep the
 * invocation ran. `opened` needs no deduplicating: a supertask a sweep opened
 * a spec review for is never met by a later scan the same invocation ran —
 * its own new sub-issue is what the next scan sees. `linked` and `refusals`
 * are deduplicated all the same, the way a refusal is — nothing in {@link
 * SpecReviewSweepOutcome}'s own type guarantees a link or a refusal is met by
 * at most one scan, so this function does not lean on it, the same way
 * {@link conflictSweepProjects} dedupes its own refusals. A project with
 * nothing opened, nothing linked and nothing refused is left out entirely.
 */
function specReviewSweepProjects(
  specReviewSweeps: SpecReviewSweepOutcome[],
): SpecReviewSweepOutcome[] {
  const projects = new Map<RepoSlug, SpecReviewSweepOutcome>();
  const seenLinks = new Set<string>();
  const seenRefusals = new Set<string>();

  for (const swept of specReviewSweeps) {
    let project = projects.get(swept.repo);
    if (project === undefined) {
      project = { repo: swept.repo, opened: [], linked: [], refusals: [] };
      projects.set(swept.repo, project);
    }
    project.opened.push(...swept.opened);

    for (const link of swept.linked) {
      const key = specReviewSweepLinkKey(swept.repo, link);
      if (seenLinks.has(key)) {
        continue;
      }
      seenLinks.add(key);
      project.linked.push(link);
    }

    for (const refusal of swept.refusals) {
      const key = specReviewSweepRefusalKey(swept.repo, refusal);
      if (seenRefusals.has(key)) {
        continue;
      }
      seenRefusals.add(key);
      project.refusals.push(refusal);
    }
  }
  return [...projects.values()].filter(
    (project) =>
      project.opened.length > 0 || project.linked.length > 0 || project.refusals.length > 0,
  );
}

/**
 * The summary line's own short aside on spec review sweeps: present only when
 * a sweep opened one, linked one or was refused something — the developer's
 * ticket to pick up starts the same as any other, so an opened or linked
 * spec review earns a place on the line itself rather than only in the body.
 */
function specReviewSweepAside(specReviewSweeps: SpecReviewSweepOutcome[]): string {
  const flagged = specReviewSweepProjects(specReviewSweeps).flatMap((project) => {
    const bits = [
      ...(project.opened.length > 0
        ? [`opened ${numbers(project.repo, project.opened)}`]
        : []),
      ...(project.linked.length > 0
        ? [`linked ${numbers(project.repo, project.linked.map((link) => link.specReview))}`]
        : []),
      ...(project.refusals.length > 0
        ? [`refused ${project.refusals.length === 1 ? "once" : `${project.refusals.length} times`}`]
        : []),
    ];
    return bits.length > 0 ? [`${project.repo} (${bits.join("; ")})`] : [];
  });
  return flagged.length > 0 ? `Spec review sweep: ${flagged.join(", ")}.` : "";
}

/**
 * One bullet per project's spec review sweep activity: a spec review it
 * opened, one it found floating and linked instead, worded distinctly from
 * an opened one so a developer who read a prior refusal sees it was
 * resolved, and a refusal naming the supertask and the error — each once,
 * however many sweeps met it, per `specReviewSweepProjects`. `undefined`
 * when no sweep this invocation opened, linked or was refused anything, so
 * the section is absent entirely.
 */
function specReviewSweepSection(
  specReviewSweeps: SpecReviewSweepOutcome[],
): string | undefined {
  const projects = specReviewSweepProjects(specReviewSweeps);
  if (projects.length === 0) {
    return undefined;
  }
  const lines = projects.flatMap((project) => [
    ...project.opened.map(
      (ticket) => `- ${project.repo}: opened ${project.repo}#${ticket.number} (${ticket.title})`,
    ),
    ...project.linked.map(
      (link) => `- ${project.repo}: linked ${project.repo}#${link.specReview.number} (${link.specReview.title})`,
    ),
    ...project.refusals.map((refusal) => specReviewSweepRefusalLine(project.repo, refusal)),
  ]);
  return ["## Spec review sweep", ...lines].join("\n");
}

/**
 * One spec review sweep refusal, naming the supertask and the error, phrased
 * by which step refused — a refusal from the read that comes before either is
 * attempted must not read as an open or a link that never happened, the way
 * a single fixed phrase for every refusal once did.
 */
function specReviewSweepRefusalLine(
  repo: RepoSlug,
  refusal: SpecReviewSweepRefusal,
): string {
  const error = withoutTrailingStop(refusal.error);
  switch (refusal.action) {
    case "read":
      return `- ${repo}: could not check ${repo}#${refusal.supertask.number} for a spec review: ${error}`;
    case "open":
      return `- ${repo}: could not open a spec review for ${repo}#${refusal.supertask.number}: ${error}`;
    case "link":
      return `- ${repo}: could not link an existing spec review to ${repo}#${refusal.supertask.number}: ${error}`;
  }
}

/** Every {@link UniformSyncSweepResult} kind `uniformSyncSweepFlagged` keeps. */
type FlaggedUniformSyncSweepResult = Exclude<UniformSyncSweepResult, { kind: "unchanged" }>;

/**
 * Every uniform sync sweep outcome worth telling the developer about: a
 * project the sweep proposed a fix for, pushed one for but could not open a
 * pull request, or could not even clone. A project the sweep found already in
 * step needs no comment, and is left out entirely — CONTEXT.md's "Uniform
 * sync sweep". One sweep runs per project per invocation, unlike a conflict
 * sweep or a spec review sweep, so there is nothing here to deduplicate the
 * way `conflictSweepProjects` and `specReviewSweepProjects` both have to.
 */
function uniformSyncSweepFlagged(
  uniformSyncSweeps: UniformSyncSweepOutcome[],
): { repo: RepoSlug; result: FlaggedUniformSyncSweepResult }[] {
  return uniformSyncSweeps.filter(
    (sweep): sweep is { repo: RepoSlug; result: FlaggedUniformSyncSweepResult } =>
      sweep.result.kind !== "unchanged",
  );
}

/** What one project's own sweep result says happened, worded for either the aside or the body. */
function uniformSyncSweepPhrase(result: FlaggedUniformSyncSweepResult): string {
  switch (result.kind) {
    case "proposed":
      return `proposed in ${result.url}`;
    case "merged":
      return `proposed and merged in ${result.url}`;
    case "left-for-human":
      return `${result.url} left for the developer: ${withoutTrailingStop(result.reason)}`;
    case "outdated":
      return `${result.url} is behind the manager's uniform files, left for the next sweep to propose again`;
    case "pushed":
      return `pushed to ${result.branch}, but ${withoutTrailingStop(result.failure)}`;
    case "refused":
      return `refused: ${withoutTrailingStop(result.error)}`;
  }
}

/**
 * The summary line's own short aside on the uniform sync sweep: present only
 * when a project's copy was actually stale, or the sweep could not even tell.
 * A project already in step appears in neither the line nor the body.
 */
function uniformSyncSweepAside(uniformSyncSweeps: UniformSyncSweepOutcome[]): string {
  const flagged = uniformSyncSweepFlagged(uniformSyncSweeps).map(
    (sweep) => `${sweep.repo} (${uniformSyncSweepPhrase(sweep.result)})`,
  );
  return flagged.length > 0 ? `Uniform sync sweep: ${flagged.join(", ")}.` : "";
}

/** One bullet per project the uniform sync sweep flagged, naming what came of it. */
function uniformSyncSweepSection(
  uniformSyncSweeps: UniformSyncSweepOutcome[],
): string | undefined {
  const flagged = uniformSyncSweepFlagged(uniformSyncSweeps);
  if (flagged.length === 0) {
    return undefined;
  }
  const lines = flagged.map(
    (sweep) => `- ${sweep.repo}: ${uniformSyncSweepPhrase(sweep.result)}`,
  );
  return ["## Uniform sync sweep", ...lines].join("\n");
}

/** A report of an aside and a section, each left out when it has nothing to say. */
function asideAndSection(aside: string, section: string | undefined): SweepReport {
  return { ...(aside === "" ? {} : { aside }), ...(section === undefined ? {} : { section }) };
}

/** The report of the uniform sync sweep over every project it swept. */
export function uniformSyncSweepReport(outcomes: UniformSyncSweepOutcome[]): SweepReport {
  return renderedFrom(outcomes, renderUniformSyncSweepReport);
}

function renderUniformSyncSweepReport(outcomes: UniformSyncSweepOutcome[]): SweepReport {
  const aside = uniformSyncSweepAside(outcomes);
  const section = uniformSyncSweepSection(outcomes);
  return asideAndSection(aside, section);
}

/** The report of the package bump sweep over every project it swept. */
export function packageBumpSweepReport(outcomes: PackageBumpOutcome[]): SweepReport {
  return renderedFrom(outcomes, renderPackageBumpSweepReport);
}

function renderPackageBumpSweepReport(outcomes: PackageBumpOutcome[]): SweepReport {
  const aside = packageBumpAside(outcomes);
  const section = packageBumpSection(outcomes);
  return asideAndSection(aside, section);
}

/**
 * The report of the triage sweep over every project it swept: one section
 * listing what it applied without asking, as `repo#n → action, because fact`
 * — what standup's gather reads. Nothing applied reports nothing.
 */
export function triageSweepReport(outcomes: TriageSweepOutcome[]): SweepReport {
  return renderedFrom(outcomes, renderTriageSweepReport);
}

function renderTriageSweepReport(outcomes: TriageSweepOutcome[]): SweepReport {
  const lines = outcomes.flatMap(({ applied }) =>
    applied.map(({ ticket, action, fact }) => `- ${ticket.repo}#${ticket.number} → ${triageActionText(action)}, because ${fact}`),
  );
  const ignored = renderIgnoredByAuthor(outcomes);
  const sections = [
    ...(lines.length === 0 ? [] : [["## Applied without asking", ...lines].join("\n")]),
    ...(ignored.length === 0 ? [] : [["## Ignored: not the developer's", ...ignored].join("\n")]),
  ];
  return sections.length === 0 ? {} : { section: sections.join("\n\n") };
}

/** An account as the summary names it: GitHub's stand-in for a deleted one reads as that. */
function accountText(author: Login): string {
  return author === GHOST_LOGIN ? "a deleted account" : author;
}

/** What the triage sweep left out because the developer did not write it: counts and accounts, never text. */
function renderIgnoredByAuthor(outcomes: TriageSweepOutcome[]): string[] {
  return outcomes.flatMap(({ ignoredDecisions = [], unjudged = [] }) => [
    ...unjudged.map(
      ({ ticket, author }) =>
        `- ${ticket.repo}#${ticket.number}: left unjudged, opened by ${accountText(author)}`,
    ),
    ...ignoredDecisions.map(({ ticket, authors }) => {
      const accounts = [...new Set(authors)].map(accountText);
      const noun = authors.length === 1 ? "decision comment" : "decision comments";
      return `- ${ticket.repo}#${ticket.number}: ${authors.length} ${noun} by ${accounts.join(", ")}`;
    }),
  ]);
}

/**
 * The report of the projects whose runs still carry the developer's
 * account-wide credential, because the registry names none for them: one
 * warning line for each, in a section of its own.
 */
export function unscopedProjectsReport(repos: RepoSlug[]): SweepReport {
  return renderedFrom(
    repos.map((repo) => ({ repo })),
    renderUnscopedProjectsReport,
  );
}

function renderUnscopedProjectsReport(unscoped: { repo: RepoSlug }[]): SweepReport {
  if (unscoped.length === 0) {
    return {};
  }
  return {
    section: [
      "## Runs not yet scoped",
      ...unscoped.map(
        ({ repo }) =>
          `- ${repo}: its runs carry your account-wide GitHub credential, since the registry names no project credential for it. Mint one scoped to that repo and add \`"credential"\` to its registry entry (the setup wizard walks through it).`,
      ),
    ].join("\n"),
  };
}

/** The report of the failing-workflow read: one waiting bullet per failing workflow. */
export function failingWorkflowsReport(failing: ProjectFailingWorkflow[]): SweepReport {
  return renderedFrom(failing, renderFailingWorkflowsReport);
}

function renderFailingWorkflowsReport(failing: ProjectFailingWorkflow[]): SweepReport {
  return failing.length === 0 ? {} : { waiting: failing.map(failingWorkflowLine) };
}

/**
 * The report of the conflict sweeps one invocation ran, every scan's outcome
 * together: deduplicated per project, as {@link conflictSweepProjects} says.
 */
export function conflictSweepReport(outcomes: ConflictSweepOutcome[]): SweepReport {
  return renderedFrom(outcomes, renderConflictSweepReport);
}

function renderConflictSweepReport(outcomes: ConflictSweepOutcome[]): SweepReport {
  return asideAndSection(conflictSweepAside(outcomes), conflictSweepSection(outcomes));
}

/**
 * The report of the spec review sweeps one invocation ran, every scan's
 * outcome together: deduplicated per project, as {@link specReviewSweepProjects}
 * says.
 */
export function specReviewSweepReport(outcomes: SpecReviewSweepOutcome[]): SweepReport {
  return renderedFrom(outcomes, renderSpecReviewSweepReport);
}

function renderSpecReviewSweepReport(outcomes: SpecReviewSweepOutcome[]): SweepReport {
  return asideAndSection(specReviewSweepAside(outcomes), specReviewSweepSection(outcomes));
}

/** The report of the merges the loop-turn sweeps settled: a section, absent when none was. */
export function settledMergesReport(settledMerges: SettledMerge[]): SweepReport {
  return renderedFrom(settledMerges, renderSettledMergesReport);
}

function renderSettledMergesReport(settledMerges: SettledMerge[]): SweepReport {
  return asideAndSection("", settledMergesSection(settledMerges));
}

/** The report of the ready-for-review marks the loop-turn sweeps settled: a section, absent when none was. */
export function settledReadiesReport(settledReadies: SettledReady[]): SweepReport {
  return renderedFrom(settledReadies, renderSettledReadiesReport);
}

function renderSettledReadiesReport(settledReadies: SettledReady[]): SweepReport {
  return asideAndSection("", settledReadiesSection(settledReadies));
}

/** What one package bump outcome says happened, worded for either the aside or the body. */
function packageBumpPhrase(outcome: PackageBumpOutcome): string {
  const { result } = outcome;
  const pkg = repoName(outcome.publisher);
  switch (result.kind) {
    case "opened":
      return `opened ${ticketReference(result.ticket)} to bump ${pkg}`;
    case "updated":
      return `rewrote ${ticketReference(result.ticket)} to bump ${pkg} to the latest release`;
    case "closed":
      return `closed ${ticketReference(result.ticket)}, since ${pkg} is pinned at ${result.pinned}, which reaches the latest release ${result.latest}`;
    case "refused":
      return `could not bump ${pkg}: ${withoutTrailingStop(result.error)}`;
  }
}

/** The summary line's own short aside on the package bump sweep: present only when it opened, rewrote, closed or was refused something. */
function packageBumpAside(packageBumpSweeps: PackageBumpOutcome[]): string {
  const phrases = packageBumpSweeps.map(
    (outcome) => `${outcome.project} (${packageBumpPhrase(outcome)})`,
  );
  return phrases.length > 0 ? `Package bumps: ${phrases.join(", ")}.` : "";
}

/** One bullet per bump ticket the package bump sweep opened, rewrote or closed, or refusal it met. */
function packageBumpSection(packageBumpSweeps: PackageBumpOutcome[]): string | undefined {
  if (packageBumpSweeps.length === 0) {
    return undefined;
  }
  return [
    "## Package bumps",
    ...packageBumpSweeps.map((outcome) => `- ${outcome.project}: ${packageBumpPhrase(outcome)}`),
  ].join("\n");
}

/** One bullet per merge left pending on checks that this invocation settled, naming what came of it. */
function settledMergesSection(settledMerges: SettledMerge[]): string | undefined {
  if (settledMerges.length === 0) {
    return undefined;
  }
  const lines = settledMerges.map(({ pullRequest, merge }) => {
    switch (merge.kind) {
      case "merged":
        return `- ${pullRequest}: merged, its checks having finished green.`;
      case "withdrawn":
        return `- ${pullRequest}: not merged, put back to draft since the merge was deferred.`;
      case "left-for-human":
        return `- ${pullRequest}:${mergeGateNote(pullRequest, merge)}`;
    }
  });
  return ["## Merges settled", ...lines].join("\n");
}

/** One bullet per draft pull request left waiting on running checks that this invocation settled. */
function settledReadiesSection(settledReadies: SettledReady[]): string | undefined {
  if (settledReadies.length === 0) {
    return undefined;
  }
  const lines = settledReadies.map(({ pullRequest, outcome }) => {
    if (typeof outcome === "object" && outcome.kind === "no-checks") {
      return `- ${pullRequest}: left for you: no checks ran on ${outcome.head}.`;
    }
    switch (outcome) {
      case "ready-for-review":
        return `- ${pullRequest}: marked ready for review, its checks having finished green.`;
      case "left-for-you":
        return `- ${pullRequest}: left for you: checks still running after a day.`;
      default:
        return `- ${pullRequest}: ${heldPhrase(outcome)}.`;
    }
  });
  return ["## Ready for review settled", ...lines].join("\n");
}

/**
 * One bullet per attempt this invocation made, its outcome, its cost beside
 * its run estimate, and the model it was started on. An attempt that started
 * no run names neither.
 */
function attemptsSection(iterations: IterationOutcome[]): string {
  const lines = iterations.map((iteration) => {
    if (ranNothing(iteration)) {
      return `- ${describeIteration(iteration)} — nothing run`;
    }
    return `- ${describeIteration(iteration)}${costClause(iteration)}${modelClause(iteration)}`;
  });
  return ["## Attempts", ...lines].join("\n");
}

/**
 * The model an attempt was started on, with the effort it started at and what
 * named the model: ` on haiku at low effort (model defaults)`.
 */
function modelClause(iteration: IterationOutcome): string {
  const effort = iteration.effort === undefined ? "" : ` at ${iteration.effort} effort`;
  const source = iteration.modelSource === undefined ? "" : ` (${iteration.modelSource})`;
  return ` on ${iteration.model ?? "the image's model"}${effort}${source}`;
}

/**
 * What a worked iteration's cost reads as: unknown when nothing recorded it,
 * beside the run estimate the gate charged, or — when it spent past that
 * estimate — the same, flagged with what the gate read the estimate from
 * (`estimateBasis`), so the developer knows whether to raise that size or
 * kind in the budget document or, for "unsized", the size `unsizedCountsAs`
 * names there. Per
 * `CONTEXT.md`'s "Run estimate": nothing here revises the estimate itself.
 *
 * The estimate is itself absent only for a ticket handed back ahead of the
 * gate (`iteration-outcome.ts`'s `Attempt.estimateCharged`), which never
 * reaches here — every iteration this is called for ran, so the gate
 * consulted it and charged one. Said as unknown rather than silently
 * dropped, on the chance that invariant ever stops holding.
 */
function costClause(iteration: IterationOutcome): string {
  const spent = iteration.tokensUsed;
  if (spent === undefined) {
    return " — cost unknown";
  }
  const estimate = iteration.estimateCharged;
  if (estimate === undefined) {
    return ` — ${tokens(spent)} tokens, estimate unknown`;
  }
  const beside = `${tokens(spent)} / ${tokens(estimate)} tokens`;
  const basis = iteration.estimateBasis === undefined ? "" : ` ${iteration.estimateBasis}`;
  return spent > estimate
    ? ` — ${beside}, over its${basis} estimate`
    : ` — ${beside}`;
}

/**
 * The blocking discoveries a discovery-blocked run's own `routing` carries,
 * each as the phrase `describeIteration` and `discoveryBlockedWaitingLine`
 * both read: a correction or a prerequisite, filed — naming the discovered
 * ticket a prerequisite opened, or the existing issue a prerequisite blocked
 * directly instead, and whether an opened one was opened from a **Ready
 * discovery** — or refused, naming why. Worded the same neutral way
 * `discoveryLines` words a refused write, rather than naming the tracker:
 * `routeRunDiscoveries` refuses every discovery the same way when it cannot
 * even resolve a target for them, which is not the tracker's doing. Read
 * from `routing` rather than recomputing the ticket's own hand-back wording,
 * so the summary and the ticket comment can drift in phrasing without
 * drifting in fact.
 *
 * A `"blocked-on-existing"` prerequisite is named here too, even though it is
 * not itself why the run stopped — `isBlockingFiledDiscovery` says as much —
 * because it only rides alongside one that is: a run whose sole blocking
 * discovery blocked on an existing issue never reaches a `discovery-blocked`
 * iteration at all, per `BlockedOnExisting`.
 */
function blockingDiscoveryPhrases(routing: DiscoveryRouting): string[] {
  const filed = routing.filed.flatMap((filed) =>
    isBlockingDiscoveryKind(filed.discovery.kind)
      ? [
          filed.action === "discovered-ticket"
            ? `a ${filed.discovery.kind}, opened as ${discoveredTicketRef(filed.ticket)}`
            : filed.action === "blocked-on-existing"
              ? `a ${filed.discovery.kind}, blocked on ${ticketReference(filed.blocker)}`
              : `a ${filed.discovery.kind}`,
        ]
      : [],
  );
  const refused = routing.refused.flatMap((refused) =>
    isBlockingDiscoveryKind(refused.discovery.kind)
      ? [`a ${refused.discovery.kind} that could not be filed: ${withoutTrailingStop(refused.reason)}`]
      : [],
  );
  return [...filed, ...refused];
}

/** `blockingDiscoveryPhrases`, joined the one way both of its callers read it. */
function blockingDiscoveryClause(routing: DiscoveryRouting): string {
  return blockingDiscoveryPhrases(routing).join("; ");
}

/**
 * The Waiting-on-you line for a ticket handed back for a blocking discovery
 * that landed: worded apart from a gave-up hand-back's bare relabel and from
 * an infrastructure failure's still-eligible line, since neither the agent
 * nor the setup is what stopped this ticket — the ticket itself is.
 */
function discoveryBlockedWaitingLine(iteration: {
  repo: RepoSlug;
  ticket: Ticket;
  discoveryReport: DiscoveryReport;
}): string {
  const blocking = blockingDiscoveryClause(iteration.discoveryReport.routing);
  return `- ${iteration.repo}#${iteration.ticket.number}: relabelled ${READY_FOR_HUMAN_LABEL} — the ticket is the problem, not the run: it filed ${blocking}`;
}

/** A ticket whose hand-back itself failed: still eligible, still waiting on a human to relabel it by hand. */
function stillEligibleLine(iteration: {
  repo: RepoSlug;
  ticket: Ticket;
}): string {
  return `- ${iteration.repo}#${iteration.ticket.number}: still ${READY_FOR_AGENT_LABEL} — the hand-back itself failed, relabel it yourself`;
}

/** What the developer may want to do about a ticket that keeps getting stopped short — said the same way everywhere it comes up. */
const CONSIDER_SPLITTING = "consider splitting it or giving it a larger size or model";

/** A limit-refused or budget-exhausted ticket whose salvage shows it has been stopped short repeatedly: worth the developer's attention, since it may need splitting or a larger size or model. */
function repeatedStopShortWaitingLine(
  iteration: { repo: RepoSlug; ticket: Ticket },
  stopShorts: number,
): string {
  return `- ${iteration.repo}#${iteration.ticket.number}: stopped short ${stopShorts} times in a row — ${CONSIDER_SPLITTING}`;
}

/**
 * What now needs the developer: a draft pull request to review, a ticket
 * relabelled for human attention, a setup that broke under a ticket it left
 * eligible, or — the one case a failed run can leave behind that is the
 * developer's alone, per `HandBackRecord`'s `"refused"` outcome — a ticket the
 * hand-back itself could not reach, still eligible and due to come round
 * again until somebody relabels it by hand. A review the loop could not
 * close is there for the same reason, as is a reviewed or applied-review
 * ticket whose pull request closed cleanly but could not be labelled: the
 * label is the developer's to add by hand. A project whose backlog was too
 * long to read in full belongs here too, in registry order, since thinning
 * it is the developer's to do regardless of what else the morning found.
 */
function waitingSection(
  iterations: IterationOutcome[],
  projects: ProjectOutcome[],
  sweepWaiting: string[],
  selfUpdateFailure: string | undefined,
): string | undefined {
  const reviewOutcomes = workedReviewOutcomes(iterations);
  const iterationLines = iterations.flatMap((iteration): string[] => {
    switch (iteration.kind) {
      case "reviewed": {
        if (reviewLeftOpen(iteration)) {
          return [notClosedLine(iteration, iteration.notClosed)];
        }
        const { merge } = iteration;
        const mergeLine = mergeGateWaitingLine(iteration.repo, iteration.ticket.pullRequest.url, merge);
        return [
          ...(iteration.notLabelled === undefined
            ? []
            : [notLabelledLine(iteration, REVIEWED_LABEL, iteration.notLabelled)]),
          ...(iteration.notReadied === undefined
            ? []
            : [notReadiedLine(iteration, iteration.notReadied)]),
          ...(iteration.notRetried === undefined
            ? []
            : [notRetriedLine(iteration, iteration.notRetried)]),
          ...(iteration.notCommented === undefined
            ? []
            : [notCommentedLine(iteration, iteration.notCommented)]),
          ...(mergeLine === undefined ? [] : [mergeLine]),
          ...(merge?.kind === "left-for-human" && merge.notLabelled !== undefined
            ? [notLabelledLine(iteration, READY_FOR_HUMAN_PULL_REQUEST_LABEL, merge.notLabelled)]
            : []),
        ];
      }
      case "applied-review": {
        const waiting = appliedReviewWaitingLine(iteration);
        return [
          ...(waiting === undefined ? [] : [waiting]),
          ...(appliedReviewNotLabelled(iteration)
            ? [notLabelledLine(iteration, APPLIED_REVIEW_LABEL, iteration.notLabelled)]
            : []),
          ...(iteration.merge?.kind === "left-for-human" && iteration.merge.notLabelled !== undefined
            ? [notLabelledLine(iteration, READY_FOR_HUMAN_PULL_REQUEST_LABEL, iteration.merge.notLabelled)]
            : []),
        ];
      }
      case "rebased": {
        const line = rebasedWaitingLine(iteration);
        return line === undefined ? [] : [line];
      }
      case "spec-reviewed":
      case "ux-reviewed":
      case "design-reviewed":
        return reportedReviewWaitingLine(iteration);
      // Closed outright, so nothing here waits on the developer — unless the
      // close itself failed, which leaves the ticket eligible and waiting the
      // same way a review or a rebase left open does.
      case "pull-request-resolved":
        return iteration.notClosed === undefined
          ? []
          : [pullRequestResolvedWaitingLine(iteration, iteration.notClosed)];
      // A limit refusal's or a provider failure's ticket waits on the
      // provider, not the developer — unless a limit refusal's or a budget
      // exhaustion's salvage shows the ticket has been stopped short
      // repeatedly, which the developer may want to act on by splitting it or
      // giving it a larger size or model.
      case "limit-refused":
      case "budget-exhausted": {
        const salvage = salvageOf(iteration.discard);
        return salvage !== undefined && salvage.stopShorts >= 2
          ? [repeatedStopShortWaitingLine(iteration, salvage.stopShorts)]
          : [];
      }
      case "provider-failed":
        return [];
      case "failed":
        return waitingOnFailure(iteration);
      // A blocking discovery's own hand-back: waits on the developer, worded
      // apart from a gave-up hand-back and an infrastructure failure, unless
      // an overlapping run already closed the ticket first or the tracker
      // refused the hand-back call itself.
      case "discovery-blocked": {
        const { handedBack } = iteration;
        if (handedBack.outcome === "refused") {
          return [stillEligibleLine(iteration)];
        }
        if (handedBack.outcome === "already-closed") {
          return [];
        }
        return [discoveryBlockedWaitingLine(iteration)];
      }
      // Kept ready-for-agent, per CONTEXT.md's "Discovery": nothing here waits
      // on the developer — the comment `fileDiscovery` already posted, and
      // selection's own blocked-ticket skip, are the whole of it.
      case "blocked-on-existing":
        return [];
      case "finished": {
        // A finished run's own hand-back, covering the two cases a queued
        // review does not: a run that committed nothing, which has nothing to
        // name but the relabel itself, and a run whose hand-back — of either
        // kind — was refused by the tracker. A ticket an overlapping run had
        // already closed needs neither: it was left exactly as it found it.
        const { handover, handedBack } = iteration;
        return [
          ...(handover === undefined
            ? []
            : handoverLines(
                iteration.repo,
                handover,
                reviewOutcomes.get(reviewKey(iteration.repo, handover)),
              )),
          ...(handedBack.outcome === "refused"
            ? [stillEligibleLine(iteration)]
            : handover === undefined && handedBack.outcome !== "already-closed"
              ? [
                  `- ${iteration.repo}#${iteration.ticket.number}: relabelled ${READY_FOR_HUMAN_LABEL} — the run committed nothing`,
                ]
              : []),
        ];
      }
    }
  });

  const backlogLines = projects.flatMap((project) =>
    project.backlogTruncated === undefined
      ? []
      : [backlogTruncatedLine(project.repo)],
  );

  const bullets = [
    ...iterationLines,
    ...backlogLines,
    ...sweepWaiting,
    ...(selfUpdateFailure === undefined ? [] : [selfUpdateFailureLine(selfUpdateFailure)]),
  ];
  return bullets.length === 0
    ? undefined
    : ["## Waiting on you", ...bullets].join("\n");
}

/** A workflow whose latest run on the default branch failed: nothing else the developer reads says so. */
function failingWorkflowLine({ repo, name, url }: ProjectFailingWorkflow): string {
  return `- ${repo}: the "${name}" workflow's latest run on the default branch failed — ${url}`;
}

/**
 * The manager home could not fast-forward itself or rebuild its sandbox
 * image, so the loop runs on code, a registry or an image that may be stale.
 */
function selfUpdateFailureLine(reason: string): string {
  const indented = reason.trim().split("\n").join("\n  ");
  return `- the manager home's self-update failed, so the loop may be running on a stale checkout or sandbox image — it said:\n  ${indented}`;
}

/** A backlog too long to read in full: the bullet names the project, since the tickets it left unread are too many to name. */
function backlogTruncatedLine(repo: RepoSlug): string {
  return `- ${repo}: holds more than 100 ${READY_FOR_AGENT_LABEL} tickets — only the newest 100 were considered`;
}

/** Keys a ticket by its repo and number, to correlate it across iterations. */
function ticketKey(repo: RepoSlug, number: number): string {
  return `${repo}#${number}`;
}

/** Keys a review ticket by its repo and number, to look it up across iterations. */
function reviewKey(repo: RepoSlug, handover: Handover): string {
  return ticketKey(repo, handover.reviewTicket.number);
}

/**
 * Every iteration this invocation itself worked a review ticket's own run,
 * keyed by repo and ticket number, so a finished run's handover line can tell
 * whether its queued review already ran. Excludes every outcome that leaves
 * the review ticket untouched: a limit refusal, and an infrastructure
 * failure, which never starts a run and is never handed back.
 */
function workedReviewOutcomes(
  iterations: IterationOutcome[],
): Map<string, IterationOutcome> {
  const outcomes = new Map<string, IterationOutcome>();
  for (const iteration of iterations) {
    if (!isReviewTicket(iteration.ticket)) {
      continue;
    }
    if (
      iteration.kind === "reviewed" ||
      iteration.kind === "pull-request-resolved" ||
      (iteration.kind === "failed" && iteration.failure.kind !== "infrastructure")
    ) {
      outcomes.set(ticketKey(iteration.repo, iteration.ticket.number), iteration);
    }
  }
  return outcomes;
}

/**
 * The Waiting-on-you lines for a finished run's handover: zero or one. A
 * review not yet worked this invocation is still queued, the same as one an
 * overlapping run closed out from under before this invocation's own attempt
 * on it could do anything — its own case names nothing for a ticket it found
 * already closed, so the queued pull request would otherwise vanish with it.
 * One that ran and closed its ticket cleanly needs a line here naming the
 * pull request as reviewed: the `reviewed` case adds nothing of its own for
 * that outcome, except — when the label itself failed — its own line about
 * the label rather than the review, so the two stand as separate lines
 * rather than one repeating the other. A clean review the merge gate merged,
 * left for the developer to merge, or could not check the turboable timeline
 * of is the one exception: the `reviewed` case already has its own line for
 * each — none once merged, the left-for-you or could-not-check line
 * otherwise — so nothing is added here, which keeps the pull request from
 * being listed twice, or a merged one from reading as if it still waited on
 * someone.
 * One that failed some other way, ran but could not close its ticket, or
 * closed instead of running because its own pull request had already
 * resolved, already has its own line — or none — from that iteration's own
 * case, so nothing is added here — a second line would only repeat it.
 */
function handoverLines(
  repo: RepoSlug,
  handover: Handover,
  reviewOutcome: IterationOutcome | undefined,
): string[] {
  if (
    reviewOutcome === undefined ||
    (reviewOutcome.kind === "failed" &&
      handedBackFailure(reviewOutcome) &&
      reviewOutcome.handedBack.outcome === "already-closed")
  ) {
    return [
      `- ${repo}: ${handover.pullRequest} — review queued as ${ticketReference(handover.reviewTicket)}`,
    ];
  }
  if (reviewOutcome.kind !== "reviewed" || reviewLeftOpen(reviewOutcome)) {
    return [];
  }
  if (!reviewOutcome.clean) {
    return [`- ${repo}: ${handover.pullRequest} — reviewed, findings posted`];
  }
  if (
    reviewOutcome.merge?.kind === "merged" ||
    reviewOutcome.merge?.kind === "left-for-human" ||
    reviewOutcome.merge?.kind === "timeline-unreadable"
  ) {
    return [];
  }
  return [
    `- ${repo}: ${handover.pullRequest} — reviewed, found nothing to flag${
      reviewOutcome.notReadied !== undefined
        ? ""
        : reviewOutcome.readyHeld === undefined
          ? ", marked ready for review"
          : `, ${heldPhrase(reviewOutcome.readyHeld)}`
    }`,
  ];
}

/**
 * Whether a review ticket's own run left its ticket open, with something
 * still left for the developer to do. Read both at the review's own case in
 * `waitingSection` and at `handoverLines`'s lookup of that same outcome by
 * the run that queued it — the two describe the same fact and must stay
 * exact inverses of each other.
 */
function reviewLeftOpen(
  outcome: Reviewed,
): outcome is Reviewed & { notClosed: NotClosed } {
  return outcome.notClosed !== undefined;
}

/**
 * Whether an applied-review iteration's pull request could not be labelled.
 * Labelling is tried once the ticket has closed or a failed close has been
 * re-read, so a refused label can accompany a `close-failed` `notClosed`.
 */
function appliedReviewNotLabelled(
  outcome: AppliedReview,
): outcome is AppliedReview & { notLabelled: NotLabelled } {
  return outcome.notLabelled !== undefined;
}

/**
 * What a failed run leaves waiting on the developer. Empty for a ticket an
 * overlapping run closed first: hand-back left it exactly as it found it, so
 * there is nothing here for the developer to do.
 */
function waitingOnFailure(iteration: Attempt & Failed): string[] {
  const { repo, ticket } = iteration;
  if (!handedBackFailure(iteration)) {
    return [
      `- ${repo}#${ticket.number}: still ${READY_FOR_AGENT_LABEL} — the sandbox or checkout failed, so fix the setup: ${withoutTrailingStop(iteration.failure.reason)}`,
    ];
  }
  const { failure, handedBack } = iteration;
  if (handedBack.outcome === "already-closed") {
    return [];
  }
  if (handedBack.outcome === "refused") {
    return [stillEligibleLine({ repo, ticket })];
  }
  switch (failure.kind) {
    case "gave-up":
      return [`- ${repo}#${ticket.number}: relabelled ${READY_FOR_HUMAN_LABEL}`];
    case "handover-failed":
      return [
        `- ${repo}#${ticket.number}: relabelled ${READY_FOR_HUMAN_LABEL} — its work is on ${workLocation(failure)}, but ${withoutTrailingStop(failure.reason)}`,
      ];
    case "model-refused":
    case "conflicting-model-labels":
    case "unusable-model-label": {
      const { problem, fix } = modelProblem(ticket, failure);
      return [
        `- ${repo}#${ticket.number}: relabelled ${READY_FOR_HUMAN_LABEL} — ${problem}, so ${fix}`,
      ];
    }
    case "unsettled-mergeability":
      return [
        `- ${repo}#${ticket.number}: relabelled ${READY_FOR_HUMAN_LABEL} — its pull request's mergeability never settled, so check whether it is still open`,
      ];
    case "uniform-files-touched":
      return [
        `- ${repo}#${ticket.number}: relabelled ${READY_FOR_HUMAN_LABEL} — ${uniformFilesTouchedPhrase(failure)}`,
      ];
    case "unusable-size-label": {
      const { problem, fix } = sizeProblem(failure);
      return [
        `- ${repo}#${ticket.number}: relabelled ${READY_FOR_HUMAN_LABEL} — ${problem}, so ${fix}`,
      ];
    }
  }
}

/** What a cut-off or budget-exhausted iteration says about a branch its discard could not throw away. Empty when there was none, or it went cleanly. */
function keptBranchNote(iteration: CutOff | BudgetExhausted): string {
  return iteration.discard.kind === "kept"
    ? ` Its branch ${iteration.run?.branch ?? ""} could not be discarded: ${withoutTrailingStop(iteration.discard.reason)}.`
    : "";
}

/**
 * As `keptBranchNote`, for a `BlockedOnExisting` iteration: it never carries a
 * `run` of its own — nothing else here needs it — so `branch` is read off the
 * iteration directly instead.
 */
function keptBlockedBranchNote(iteration: BlockedOnExisting): string {
  return iteration.discard.kind === "kept"
    ? ` Its branch ${iteration.branch} could not be discarded: ${withoutTrailingStop(iteration.discard.reason)}.`
    : "";
}

/** `discard`'s salvage, when it is one — undefined for every other `Discard` kind. */
function salvageOf(discard: Discard): Salvaged | undefined {
  return discard.kind === "salvaged" ? discard : undefined;
}

/**
 * The clause a cut-off iteration's line adds when its branch was salvaged:
 * naming it, and that the ticket's next run will continue on it — see
 * CONTEXT.md's "Salvage". Empty when nothing was salvaged.
 */
function salvagedBranchNote(salvage: Salvaged | undefined): string {
  return salvage === undefined
    ? ""
    : ` Its branch ${salvage.branch} was salvaged: the ticket's next run will continue on it.`;
}

/**
 * `salvagedBranchNote`, plus — for a limit refusal or a budget exhaustion
 * only — a warning once its ticket's own count of stop-shorts in a row
 * reaches two, since that is worth splitting it or giving it a larger size or
 * model over; at exactly one it stays quiet, a single stop-short being
 * unremarkable. An infrastructure failure never adds the warning here: its
 * own `stopShorts` only ever repeats what an earlier stop-short already
 * recorded, so this line's count would not be its own (see
 * `InfrastructureFailure.salvage`).
 */
function salvageNote(salvage: Salvaged | undefined): string {
  if (salvage === undefined) {
    return "";
  }
  const kept = salvagedBranchNote(salvage);
  return salvage.stopShorts < 2
    ? kept
    : `${kept} This ticket has been stopped short ${salvage.stopShorts} times in a row: ${CONSIDER_SPLITTING}.`;
}

/**
 * The transcript a run left, said as its own clause — empty when none was
 * found. The ticket this reports for (#409): after any sandboxed run exits,
 * its session transcript exists on the host, and the run's own outcome or
 * summary says where — this is the summary half of that.
 */
function transcriptNote(transcript: TranscriptPath | undefined): string {
  return transcript === undefined ? "" : ` Transcript: ${transcript}.`;
}

/** One line for one iteration: what it landed, why it did not finish, or what it found. */
function describeIteration(iteration: IterationOutcome): string {
  switch (iteration.kind) {
    case "limit-refused":
      return `The provider limit refused the run on ${iteration.repo}#${iteration.ticket.number}.${keptBranchNote(iteration)}${salvageNote(salvageOf(iteration.discard))}${transcriptNote(iteration.transcript)}`;
    case "provider-failed":
      return `A provider failure stopped the run on ${iteration.repo}#${iteration.ticket.number}: ${withoutTrailingStop(iteration.providerFailure)}.${keptBranchNote(iteration)}${transcriptNote(iteration.transcript)}`;
    case "budget-exhausted":
      return `The run on ${iteration.repo}#${iteration.ticket.number} was stopped by its spend ceiling: ${withoutTrailingStop(iteration.words)}.${keptBranchNote(iteration)}${salvageNote(salvageOf(iteration.discard))}${transcriptNote(iteration.transcript)}`;
    case "failed": {
      const { repo, ticket } = iteration;
      // Named as a rebase, since a rebase ticket's own title says nothing a
      // reader of the summary would tell apart from an apply-review's.
      const attempted = isRebaseTicket(ticket)
        ? `a rebase of ${ticket.pullRequest.url} on ${repo}`
        : repo;
      return `Attempted ${attempted}: ${stoppedBecause(iteration)}${transcriptNote(iteration.transcript)}`;
    }
    case "reviewed":
      return `${reviewSummary(iteration)}${transcriptNote(iteration.review.transcript)}`;
    case "applied-review":
      return `${appliedReviewSummary(iteration)}${transcriptNote(iteration.review?.transcript)}`;
    case "rebased":
      return `${rebasedSummary(iteration)}${transcriptNote(iteration.rebase?.transcript)}`;
    case "spec-reviewed":
    case "ux-reviewed":
    case "design-reviewed":
      return `${reportedReviewSummary(iteration)}${transcriptNote(iteration.review.transcript)}`;
    case "pull-request-resolved":
      return pullRequestResolvedSummary(iteration);
    case "finished":
      return `Worked ${iteration.repo}: ${landed(iteration)}.${queued(iteration)}${handbackNote(iteration)}${transcriptNote(iteration.run.transcript)}`;
    case "discovery-blocked": {
      const blocking = blockingDiscoveryClause(iteration.discoveryReport.routing);
      return `Worked ${iteration.repo}#${iteration.ticket.number}: the ticket is the problem, not the run — it filed ${blocking}.${transcriptNote(iteration.transcript)}`;
    }
    case "blocked-on-existing": {
      const on = blockedOnExistingRefs(iteration.discoveryReport.routing).join(", ");
      return `Worked ${iteration.repo}#${iteration.ticket.number}: kept ${READY_FOR_AGENT_LABEL} — blocked on ${on} until it closes.${keptBlockedBranchNote(iteration)}${transcriptNote(iteration.transcript)}`;
    }
  }
}

/**
 * The existing issue, or issues, a `blocked-on-existing` iteration's own
 * `routing` named — the ticket reference `fileDiscovery`'s own comment
 * already carries, read back here rather than recomputed, per
 * `blockingDiscoveryPhrases`'s own reasoning.
 */
function blockedOnExistingRefs(routing: DiscoveryRouting): string[] {
  return routing.filed.flatMap((filed) =>
    filed.action === "blocked-on-existing"
      ? [ticketReference(filed.blocker)]
      : opensBlockingTicket(filed)
        ? [ticketReference(filed.ticket)]
        : [],
  );
}

/**
 * Says when a finished run's own hand-back — the relabel that takes its
 * ticket out of the queue — was refused. Empty when it succeeded, since
 * `landed` and `queued` already say what became of the run itself, and a
 * ticket successfully handed back needs nothing more said about it here.
 *
 * Reads through `handedBackNow`, the same function a failed iteration's own
 * `stoppedBecause` reads, so a refused hand-back is said one way rather than
 * in two wordings that drift apart from each other.
 */
function handbackNote(finished: Finished): string {
  return finished.handedBack.outcome !== "refused"
    ? ""
    : ` ${handedBackNow("The ticket", finished.handedBack)}`;
}

/**
 * How a review ticket's own run reads to the developer: where its findings
 * landed, or why the loop could not finish the ticket off. A clean review on
 * a turbo project also says what the merge gate came to
 * (`readyPhrase`/`mergeGateNote`) — CONTEXT.md's "Turboable", ADR 0009 —
 * exactly as `appliedReviewSummary` does for an apply-review ticket's own
 * finish.
 */
function reviewSummary(
  iteration: { repo: RepoSlug; ticket: ReviewTicket } & Reviewed,
): string {
  const { repo, ticket, clean, notClosed, notLabelled, notReadied, notRetried, notCommented, merge } =
    iteration;
  const pullRequest = ticket.pullRequest.url;
  switch (notClosed?.kind) {
    case undefined: {
      const posted = clean
        ? `Reviewed ${repo}#${ticket.number}: found nothing to flag on ${pullRequest}${
            notReadied === undefined ? `, ${cleanPhrase(merge, iteration.readyHeld)}` : ""
          }.`
        : `Reviewed ${repo}#${ticket.number}: posted findings on ${pullRequest}.`;
      const labelNote =
        notLabelled === undefined
          ? ""
          : ` ${notLabelledNote(pullRequest, REVIEWED_LABEL, notLabelled)}.`;
      const readyNote =
        notReadied === undefined ? "" : ` ${notReadiedNote(pullRequest, notReadied)}.`;
      const retryNote =
        notRetried === undefined ? "" : ` ${notRetriedNote(pullRequest, notRetried)}.`;
      const commentNote =
        notCommented === undefined ? "" : ` ${notCommentedNote(pullRequest, notCommented)}.`;
      return `${posted}${labelNote}${readyNote}${retryNote}${commentNote}${mergeGateNote(pullRequest, merge)}`;
    }
    case "check-failed":
      return `Reviewed ${repo}#${ticket.number}, but ${pullRequest} could not be checked for a posted review: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}: check ${pullRequest} and close it yourself.`;
    case "close-failed": {
      const posted = clean
        ? `found nothing to flag on ${pullRequest}`
        : `posted findings on ${pullRequest}`;
      return `Reviewed ${repo}#${ticket.number}: ${posted}, but the ticket could not be closed: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}: close it yourself.`;
    }
  }
}

/**
 * The sentence a failed label reads as, wherever it is said: read at
 * `notLabelledLine`, and inline at the end of `reviewSummary` and
 * `appliedReviewSummary`'s own clean-outcome sentence — so a refused label is
 * said one way rather than in three wordings that drift apart from each
 * other.
 */
function notLabelledNote(
  pullRequest: PullRequestUrl,
  label: PullRequestLabel,
  { error }: NotLabelled,
): string {
  return `${pullRequest} could not be labelled ${label}: ${withoutTrailingStop(error)}; add the label yourself`;
}

/**
 * The Waiting-on-you line for a review or apply-review iteration whose ticket
 * closed but whose pull request could not be labelled `label`. Read at both
 * kinds' own case in `waitingSection`, once each has ruled out `notClosed`:
 * labelling is tried only after the ticket has already closed, so the two
 * never both apply to the same iteration.
 */
function notLabelledLine(
  { repo, ticket }: { repo: RepoSlug; ticket: PullRequestTicket },
  label: PullRequestLabel,
  notLabelled: NotLabelled,
): string {
  return `- ${repo}#${ticket.number}: ${notLabelledNote(ticket.pullRequest.url, label, notLabelled)}`;
}

/**
 * The sentence a clean review's refused ready-mark reads as, wherever it is
 * said: read at `notReadiedLine`, and inline at the end of `reviewSummary`'s
 * clean-outcome sentence — so a refused ready-mark is said one way rather
 * than in two wordings that drift apart from each other. CONTEXT.md's "Clean
 * review".
 */
function notReadiedNote(pullRequest: PullRequestUrl, { error }: NotReadied): string {
  return `${pullRequest} could not be marked ready for review: ${withoutTrailingStop(error)}; mark it ready yourself`;
}

/**
 * The sentence a clean review's red checks that could not be retried read as,
 * wherever it is said: read at `notRetriedLine`, and inline at the end of
 * `reviewSummary`'s clean-outcome sentence. As `retry-failed` for an
 * apply-review finish: the checks are the developer's to fix.
 */
function notRetriedNote(pullRequest: PullRequestUrl, { error }: NotRetried): string {
  return `${pullRequest}'s failing checks could not be retried: ${withoutTrailingStop(error)}; fix them yourself and mark it ready`;
}

/** The Waiting-on-you line for a clean review iteration whose red checks could not be retried. */
function notRetriedLine(
  { repo, ticket }: { repo: RepoSlug; ticket: ReviewTicket },
  notRetried: NotRetried,
): string {
  return `- ${repo}#${ticket.number}: ${notRetriedNote(ticket.pullRequest.url, notRetried)}`;
}

/**
 * The Waiting-on-you line for a clean review iteration whose closed ticket's
 * pull request could not be marked ready. Read at the `reviewed` case in
 * `waitingSection`, once it has ruled out `notClosed`: the ready-mark is
 * tried only after the ticket has already closed, so the two never both
 * apply to the same iteration.
 */
function notReadiedLine(
  { repo, ticket }: { repo: RepoSlug; ticket: ReviewTicket },
  notReadied: NotReadied,
): string {
  return `- ${repo}#${ticket.number}: ${notReadiedNote(ticket.pullRequest.url, notReadied)}`;
}

/**
 * The sentence a turbo project's refused comment reads as, wherever it is
 * said: read at `notCommentedLine`, and inline at the end of `reviewSummary`'s
 * clean-outcome sentence — so a refused comment is said one way rather than
 * in two wordings that drift apart from each other. CONTEXT.md's "Turbo",
 * ADR 0006.
 */
function notCommentedNote(
  pullRequest: PullRequestUrl,
  { error }: NotCommented,
): string {
  return `${pullRequest} could not be posted ${APPLY_REVIEW_COMMENT} on: ${withoutTrailingStop(error)}; comment it yourself`;
}

/**
 * The Waiting-on-you line for a turbo review iteration whose closed ticket's
 * pull request could not be commented on. Read at the `reviewed` case in
 * `waitingSection`, once it has ruled out `notClosed`: the comment is tried
 * only after the ticket has already closed, so the two never both apply to
 * the same iteration.
 */
function notCommentedLine(
  { repo, ticket }: { repo: RepoSlug; ticket: ReviewTicket },
  notCommented: NotCommented,
): string {
  return `- ${repo}#${ticket.number}: ${notCommentedNote(ticket.pullRequest.url, notCommented)}`;
}

/** The Waiting-on-you line for a review that ran but left its ticket open. */
function notClosedLine(
  { repo, ticket, clean }: { repo: RepoSlug; ticket: ReviewTicket; clean?: boolean },
  notClosed: NotClosed,
): string {
  const still = `- ${repo}#${ticket.number}: still ${READY_FOR_AGENT_LABEL}`;
  switch (notClosed.kind) {
    case "check-failed":
      return `${still} — ${ticket.pullRequest.url} could not be checked for a posted review: ${withoutTrailingStop(notClosed.error)}; check it and close the ticket yourself`;
    case "close-failed": {
      const posted = clean
        ? `${ticket.pullRequest.url} was found clean`
        : `its findings are on ${ticket.pullRequest.url}`;
      return `${still} — ${posted}, but it could not be closed: ${withoutTrailingStop(notClosed.error)}; close it yourself`;
    }
  }
}

/** An apply-review iteration, with the ticket it worked. */
type AppliedReviewIteration = Attempt<ApplyReviewTicket> & AppliedReview;

/** What the replies came to on the pull request, or that there were none to post. */
function answered({ ticket, answers }: AppliedReviewIteration): string {
  const pullRequest = ticket.pullRequest.url;
  return answers === undefined
    ? `nothing left to apply on ${pullRequest}`
    : `${answers.applied} applied, ${answers.declined} declined on ${pullRequest}`;
}

/**
 * The clean-outcome tail of `appliedReviewSummary` and `reviewSummary`: what
 * the merge gate came to — CONTEXT.md's "Turboable", ADR 0009 — naming the
 * implementation ticket it closed, beside the pull request itself, so the
 * developer can't mistake the ticket number for a second pull request.
 */
function readyPhrase(merge: MergeGate | undefined): string {
  return merge?.kind === "merged"
    ? `merged, closing ${ticketReference(merge.implementationTicket)}, its branch deleted`
    : "now ready for review";
}

/** Why a pull request was left a draft, as every summary words it: the one source of both phrases. */
function heldPhrase(held: ReadyHold): string {
  switch (held.kind) {
    case "checks-running":
      return "left draft: checks still running; a later run marks it ready for review once green";
    case "checks-failing":
      return held.retry === undefined ? "left draft: checks failing" : checksRetryPhrase(held.retry);
  }
}

/**
 * What an apply-review iteration's red checks came to, in the phrases the
 * merge gate's own "left for you" lines use.
 */
function checksRetryPhrase(retry: ChecksRetry): string {
  return retry.kind === "queued"
    ? `checks failing (${retry.checks.join(", ")}); queued apply-review #${retry.ticket.number} to fix them`
    : "left for you: checks still failing after one fix attempt";
}

/** `heldPhrase` where the ready-mark held, else `readyPhrase`: what the clean outcome says of the pull request. */
function cleanPhrase(merge: MergeGate | undefined, held: ReadyHold | undefined): string {
  return held === undefined ? readyPhrase(merge) : heldPhrase(held);
}

/**
 * Appended to `appliedReviewSummary`'s clean-outcome sentence when the run
 * demoted `pullRequest`'s own closing reference: empty where `demoted` is
 * absent, since most iterations demote nothing. Read `readyPhrase` first —
 * whoever merges `pullRequest` needs to know it no longer closes `demoted`
 * before they act on "now ready for review" or a turbo merge.
 */
function demotedNote(pullRequest: PullRequestUrl, demoted: Ticket | undefined): string {
  return demoted === undefined
    ? ""
    : ` ${pullRequest} no longer closes ${ticketReference(demoted)}: a still-open \`Blocked on:\` demoted its \`Closes\` line to \`Part of\`.`;
}

/**
 * What the merge gate left for the developer, appended to
 * `appliedReviewSummary` and `reviewSummary`'s own clean-outcome sentence:
 * empty on a project that is not turbo, since it never asks at all. A
 * `not-turboable` verdict names the gate's own reason — CONTEXT.md's
 * "Turboable", ADR 0009 — only where `declinedGrant` is present: the
 * implementation ticket carried `turboable`, and the gate declined it
 * anyway, so the sentence doesn't read exactly like a ticket never labelled
 * at all. Where `declinedGrant` is absent — no grant to report, whether
 * because the implementation ticket was never found, carried no run span,
 * or never carried `turboable` in the first place — the sentence stays the
 * ordinary `now ready for review`, the same as on a project that isn't
 * turbo. Either way the sentence is all it says of a decline: only a grant
 * declined `inside-run-span` or `no-grant-record` also gets a Waiting-on-you
 * line (`mergeGateWaitingLine`), saying why the grant did not count. A
 * `timeline-unreadable` gate gets its own note too, since a read failure is
 * not proof the pull request was ineligible, unlike `not-turboable`.
 */
function mergeGateNote(pullRequest: PullRequestUrl, merge: MergeGate | undefined): string {
  if (merge?.kind === "timeline-unreadable") {
    const phrase = timelineUnreadablePhrase(merge.error);
    return ` ${phrase.charAt(0).toUpperCase()}${phrase.slice(1)}.`;
  }
  if (merge?.kind === "not-turboable" && merge.declinedGrant !== undefined) {
    return ` Not merged: ${withoutTrailingStop(merge.reason)}.`;
  }
  if (merge?.kind === "checks-pending") {
    return " Not merged yet: its checks are still running; a later run merges it once they are green.";
  }
  if (merge?.kind !== "left-for-human") {
    return "";
  }
  const left = ` Left for you to merge: ${withoutTrailingStop(merge.reason)}.`;
  return merge.notLabelled === undefined
    ? left
    : `${left} ${notLabelledNote(pullRequest, READY_FOR_HUMAN_PULL_REQUEST_LABEL, merge.notLabelled)}.`;
}

/**
 * The lowercase phrase a merge gate read failure reads as: shared by
 * `timelineUnreadableWaitingLine`, after its own dash, and `mergeGateNote`,
 * which capitalizes it to open a new sentence.
 */
function timelineUnreadablePhrase(error: string): string {
  return `merge gate could not check turboable: ${withoutTrailingStop(error)}; merge it yourself if it was turboable`;
}

/**
 * The Waiting-on-you line for a pull request the merge gate could not check
 * the turboable timeline of: the gate never settled eligibility, so this is
 * not the ordinary `ready for review` line a `not-turboable` verdict leaves
 * unremarked — the developer needs to know the gate never ran.
 */
function timelineUnreadableWaitingLine(repo: RepoSlug, pullRequest: PullRequestUrl, error: string): string {
  return `- ${repo}: ${pullRequest} — ${timelineUnreadablePhrase(error)}`;
}

/** How the developer grants a ticket turboable so the merge gate counts it. */
const GRANT_COMMAND = "npm run grant -- O/R#n";

/** The Waiting-on-you line for a pull request whose `turboable` grant did not count, for `because`. */
function grantDidNotCountLine(repo: RepoSlug, pullRequest: PullRequestUrl, because: string): string {
  return `- ${repo}: ${pullRequest} — ready for review; its turboable grant didn't count, since ${because} — grant future tickets with \`${GRANT_COMMAND}\``;
}

/**
 * The Waiting-on-you line for what the merge gate left the developer to do
 * themselves: merge a pull request it left for human review, or check
 * turboable itself for one whose timeline it could not read, or review one
 * whose `turboable` grant fell inside a run span, or lacked the grant record
 * the manager's own repo requires, and so did not count.
 * Undefined for every other verdict — merged or any other not-turboable
 * leave nothing to add, and a caller with no merge gate at all has nothing
 * to ask this about. Shared by `waitingSection`'s `reviewed` case and
 * `appliedReviewWaitingLine`, so a verdict kind added later needs one edit
 * instead of two.
 */
function mergeGateWaitingLine(
  repo: RepoSlug,
  pullRequest: PullRequestUrl,
  merge: MergeGate | undefined,
): string | undefined {
  switch (merge?.kind) {
    case "left-for-human":
      return `- ${repo}: ${pullRequest} — left for you to merge: ${withoutTrailingStop(merge.reason)}`;
    case "timeline-unreadable":
      return timelineUnreadableWaitingLine(repo, pullRequest, merge.error);
    case "not-turboable":
      switch (merge.declinedGrant) {
        case "inside-run-span":
          return grantDidNotCountLine(repo, pullRequest, "it was clicked on GitHub while a run was going");
        case "no-grant-record":
          return grantDidNotCountLine(repo, pullRequest, "the manager's own repo needs a grant record");
        default:
          return undefined;
      }
    default:
      return undefined;
  }
}

/**
 * How an apply-review ticket's iteration reads to the developer: what it
 * applied and declined, that the pull request is ready for review or, on a
 * turbo project, what the merge gate came to — or why the loop could not
 * finish the ticket off.
 */
function appliedReviewSummary(iteration: AppliedReviewIteration): string {
  const { repo, ticket, notClosed, notLabelled, merge, demoted } = iteration;
  const pullRequest = ticket.pullRequest.url;
  const applied = `Applied review on ${repo}#${ticket.number}`;
  switch (notClosed?.kind) {
    case undefined: {
      const ready = `${applied}: ${answered(iteration)}, ${
        cleanPhrase(merge, iteration.readyHeld)
      }.`;
      const labelled = notLabelled === undefined
        ? ready
        : `${ready} ${notLabelledNote(pullRequest, APPLIED_REVIEW_LABEL, notLabelled)}.`;
      return `${labelled}${demotedNote(pullRequest, demoted)}${mergeGateNote(pullRequest, merge)}`;
    }
    case "check-failed":
      return `${applied}, but ${pullRequest} could not be checked for its answers: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}, and ${pullRequest} still a draft: check it, mark it ready and close the ticket yourself.`;
    case "demote-failed":
      return `${applied}: ${answered(iteration)}, but a still-open Blocked on: could not be taken off ${pullRequest}'s closing reference: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}, and ${pullRequest} still a draft: change its "Closes #${notClosed.ticket.number}." to "Part of #${notClosed.ticket.number}.", then mark it ready and close the ticket yourself.`;
    case "ready-failed":
      return `${applied}: ${answered(iteration)}, but it could not be marked ready for review: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}: mark ${pullRequest} ready and close the ticket yourself.`;
    case "retry-failed":
      return `${applied}: ${answered(iteration)}, but ${pullRequest}'s failing checks could not be retried: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}, and ${pullRequest} still a draft: fix the checks yourself, mark it ready and close the ticket.`;
    case "close-failed":
      // The label and the merge gate run after a failed close too, so what
      // they came to is said beside it.
      return `${applied}: ${answered(iteration)}, ${
        cleanPhrase(merge, iteration.readyHeld)
      }, but the ticket could not be closed: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}: close it yourself.${
        notLabelled === undefined ? "" : ` ${notLabelledNote(pullRequest, APPLIED_REVIEW_LABEL, notLabelled)}.`
      }${demotedNote(pullRequest, demoted)}${mergeGateNote(pullRequest, merge)}`;
  }
}

/**
 * The Waiting-on-you line for an apply-review iteration: its pull request to
 * review or, on a turbo project, to merge yourself once the gate leaves it or
 * could not check its turboable timeline — or the ticket left open. Absent
 * once the merge gate has merged the pull request itself: nothing is left for
 * the developer to do.
 */
function appliedReviewWaitingLine(iteration: AppliedReviewIteration): string | undefined {
  const { repo, ticket, notClosed, merge } = iteration;
  const pullRequest = ticket.pullRequest.url;
  const still = `- ${repo}#${ticket.number}: still ${READY_FOR_AGENT_LABEL}`;
  switch (notClosed?.kind) {
    case undefined:
      if (merge?.kind === "merged") {
        return undefined;
      }
      if (iteration.readyHeld?.kind === "checks-running") {
        return undefined;
      }
      const retry = iteration.readyHeld?.kind === "checks-failing" ? iteration.readyHeld.retry : undefined;
      if (retry?.kind === "queued") {
        return undefined;
      }
      if (retry?.kind === "exhausted") {
        return `- ${repo}#${ticket.number}: ${checksRetryPhrase(retry)} — ${pullRequest} stays a draft`;
      }
      if (iteration.readyHeld?.kind === "checks-failing" && merge?.kind !== "left-for-human") {
        return `- ${repo}: ${pullRequest} — ${heldPhrase(iteration.readyHeld)}`;
      }
      return mergeGateWaitingLine(repo, pullRequest, merge) ?? `- ${repo}: ${pullRequest} — ready for review`;
    case "check-failed":
      return `${still} — ${pullRequest} could not be checked for its answers: ${withoutTrailingStop(notClosed.error)}; check it, mark it ready and close the ticket yourself`;
    case "demote-failed":
      return `${still} — a still-open Blocked on: could not be taken off ${pullRequest}'s closing reference: ${withoutTrailingStop(notClosed.error)}; change its "Closes #${notClosed.ticket.number}." to "Part of #${notClosed.ticket.number}.", then mark it ready and close the ticket yourself`;
    case "ready-failed":
      return `${still} — ${pullRequest} could not be marked ready for review: ${withoutTrailingStop(notClosed.error)}; mark it ready and close the ticket yourself`;
    case "retry-failed":
      return `${still} — ${pullRequest}'s failing checks could not be retried: ${withoutTrailingStop(notClosed.error)}; fix them yourself, mark it ready and close the ticket`;
    case "close-failed":
      return `${still} — ${pullRequest} ${
        merge?.kind === "merged" ? "was merged" : "is ready for review"
      }, but the ticket could not be closed: ${withoutTrailingStop(notClosed.error)}; close it yourself`;
  }
}

/** A rebase iteration, with the ticket it worked. */
type RebasedIteration = Attempt<RebaseTicket> & Rebased;

/** What became of the pull request: rebased by the run, or already on its base. */
function rebasedWhat({ repo, ticket, rebase }: RebasedIteration): string {
  const pullRequest = ticket.pullRequest.url;
  return rebase === undefined
    ? `Nothing to rebase for ${repo}#${ticket.number}: ${pullRequest} already sits on its base`
    : `Rebased ${pullRequest} for ${repo}#${ticket.number}`;
}

/**
 * How a rebase ticket's iteration reads to the developer: that its pull
 * request no longer conflicts, or why the loop could not finish the ticket
 * off. Nothing is said of its draft state, which a rebase leaves alone.
 */
function rebasedSummary(iteration: RebasedIteration): string {
  const { ticket, rebase, notClosed } = iteration;
  const pullRequest = ticket.pullRequest.url;
  const what = rebasedWhat(iteration);
  const clean =
    rebase === undefined ? what : `${what}: it no longer conflicts with its base`;
  switch (notClosed?.kind) {
    case undefined:
      return `${clean}${promotedClause(pullRequest, iteration)}`;
    case "check-failed":
      return `${what}, but ${pullRequest} could not be checked for conflicts: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}: check it and close the ticket yourself.`;
    case "label-failed":
      return `${clean}, but ${NEEDS_REBASE_LABEL} could not be taken off it: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}: take the label off and close the ticket yourself.`;
    case "close-failed":
      return `${clean}, but the ticket could not be closed: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}: close it yourself.`;
  }
}

/**
 * What a rebase finish says after its clean sentence when it also promoted the
 * pull request: just the closing stop where it did not. A pull request still
 * a draft (`readyHeld`) is said to have stayed one, with no merge note.
 */
function promotedClause(
  pullRequest: PullRequestUrl,
  { merge, readyHeld }: Pick<RebasedIteration, "merge" | "readyHeld">,
): string {
  if (readyHeld !== undefined) {
    return `; ${pullRequest} stayed a draft: its checks are still running.`;
  }
  if (merge === undefined) {
    return ".";
  }
  return `; ${pullRequest}, handed back earlier, is now ${readyPhrase(merge)}.${mergeGateNote(pullRequest, merge)}`;
}

/**
 * The Waiting-on-you line for a rebase iteration: its pull request to merge,
 * or the ticket left open. Absent once the merge gate merged the pull request.
 */
function rebasedWaitingLine(iteration: RebasedIteration): string | undefined {
  const { repo, ticket, rebase, notClosed, merge } = iteration;
  const pullRequest = ticket.pullRequest.url;
  const still = `- ${repo}#${ticket.number}: still ${READY_FOR_AGENT_LABEL}`;
  switch (notClosed?.kind) {
    case undefined:
      if (iteration.readyHeld !== undefined) {
        return `- ${repo}: ${pullRequest} — rebased, but still a draft: its checks are still running`;
      }
      if (merge?.kind === "merged") {
        return undefined;
      }
      if (merge !== undefined) {
        return mergeGateWaitingLine(repo, pullRequest, merge) ?? `- ${repo}: ${pullRequest} — ready for review`;
      }
      return rebase === undefined
        ? `- ${repo}: ${pullRequest} — already on its base`
        : `- ${repo}: ${pullRequest} — rebased onto its base`;
    case "check-failed":
      return `${still} — ${pullRequest} could not be checked for conflicts: ${withoutTrailingStop(notClosed.error)}; check it and close the ticket yourself`;
    case "label-failed":
      return `${still} — ${NEEDS_REBASE_LABEL} could not be taken off ${pullRequest}: ${withoutTrailingStop(notClosed.error)}; take it off and close the ticket yourself`;
    case "close-failed":
      return `${still} — ${pullRequest} no longer conflicts, but the ticket could not be closed: ${withoutTrailingStop(notClosed.error)}; close it yourself`;
  }
}

/** A spec review, ux review or design review iteration, with the ticket it worked. */
type ReportedReviewIteration =
  | (Attempt<SpecReviewTicket> & SpecReviewed)
  | (Attempt<UxReviewTicket> & UxReviewed)
  | (Attempt<DesignReviewTicket> & DesignReviewed);

/** The tickets a ux or design review's findings were filed as, when it closed instead of handing back. */
function filedFindings(iteration: ReportedReviewIteration): Ticket[] | undefined {
  return "filed" in iteration ? iteration.filed : undefined;
}

/**
 * How a spec review, ux review or design review ticket's iteration reads to the developer:
 * that it ran and reported. A spec review's findings are the hand-back
 * comment itself, per CONTEXT.md's "Spec review ticket", so it names only
 * that it ran, plus whatever `handedBackNow` says when the hand-back itself
 * was refused. A ux or design review whose findings were filed closed its
 * ticket instead, per CONTEXT.md's "UX review ticket" and "Design review
 * ticket", and says how many.
 */
function reportedReviewSummary(iteration: ReportedReviewIteration): string {
  const { repo, ticket, handedBack } = iteration;
  const now =
    handedBack.outcome === "refused"
      ? ` ${handedBackNow(ticketReference(ticket), handedBack)}`
      : "";
  const verb = {
    "spec-reviewed": "Spec-reviewed",
    "ux-reviewed": "UX-reviewed",
    "design-reviewed": "Design-reviewed",
  }[iteration.kind];
  const filed = filedFindings(iteration);
  if (filed !== undefined) {
    const noun = filed.length === 1 ? "finding" : "findings";
    return `${verb} ${repo}#${ticket.number}: filed ${filed.length} ${noun} as needs-triage ${filed.length === 1 ? "ticket" : "tickets"} and closed it.`;
  }
  return `${verb} ${repo}#${ticket.number}: its findings are on the ticket.${now}`;
}

/**
 * The Waiting-on-you line for a spec review, ux review or design review iteration: relabelled for a
 * human with its findings on the ticket, or still eligible when the
 * hand-back itself failed. Nothing when an overlapping run had already
 * closed the ticket — left exactly as it found it.
 */
function reportedReviewWaitingLine(iteration: ReportedReviewIteration): string[] {
  const { repo, ticket, handedBack } = iteration;
  if (handedBack.outcome === "refused") {
    return [stillEligibleLine(iteration)];
  }
  if (handedBack.outcome === "already-closed") {
    return [];
  }
  // Closed, its findings filed as tickets the standup already counts.
  if (filedFindings(iteration) !== undefined) {
    return [];
  }
  return [
    `- ${repo}#${ticket.number}: relabelled ${READY_FOR_HUMAN_LABEL} — its findings are on the ticket`,
  ];
}

/** A pull request ticket iteration, with the ticket it worked. */
type PullRequestResolvedIteration = Attempt<PullRequestTicket> &
  PullRequestResolved;

/**
 * How a pull request ticket's iteration reads to the developer when its own
 * pull request was already merged or closed: closed with no run, or why the
 * loop could not close it.
 */
function pullRequestResolvedSummary(
  iteration: PullRequestResolvedIteration,
): string {
  const { repo, ticket, resolution, notClosed } = iteration;
  const pullRequest = ticket.pullRequest.url;
  const what = pullRequestResolutionPhrase(resolution);
  if (notClosed === undefined) {
    return `Closed ${repo}#${ticket.number}: ${pullRequest} was already ${what}, so no run started.`;
  }
  return `${repo}#${ticket.number}: ${pullRequest} was already ${what}, but the ticket could not be closed: ${withoutTrailingStop(notClosed.error)}. Still ${READY_FOR_AGENT_LABEL}: close it yourself.`;
}

/** The Waiting-on-you line for a pull request ticket the loop found already resolved but could not close. */
function pullRequestResolvedWaitingLine(
  { repo, ticket }: PullRequestResolvedIteration,
  notClosed: NotClosed & { kind: "close-failed" },
): string {
  return `- ${repo}#${ticket.number}: still ${READY_FOR_AGENT_LABEL} — its pull request is already resolved, but the ticket could not be closed: ${withoutTrailingStop(notClosed.error)}; close it yourself`;
}

/**
 * The review waiting on the developer, named by number because that is how a
 * backlog is read. Nothing to say on a morning that opened no pull request,
 * which is the only morning that queues no review.
 */
function queued(finished: Finished): string {
  const review = finished.handover?.reviewTicket;
  return review === undefined ? "" : ` Queued ${ticketReference(review)} to review it.`;
}

/**
 * The clause naming what became of a failed ticket's own hand-back: handed
 * back for a human, left alone because an overlapping run had already closed
 * it, or still eligible because the hand-back itself failed.
 */
function handedBackNow(which: string, handedBack: HandBackRecord): string {
  switch (handedBack.outcome) {
    case "handed-back":
      return "Handed back for a human.";
    case "already-closed":
      return `${which} was already closed by another run, so it was left alone.`;
    case "refused":
      return `${which} is still ${READY_FOR_AGENT_LABEL} and will come round again — the hand-back itself failed: ${withoutTrailingStop(handedBack.reason)}; relabel it yourself.`;
  }
}

/**
 * Why the morning stopped, in the half-sentence the summary carries.
 *
 * Names the ticket, because the developer's next move is to open it: the whole
 * of what happened is in the comment waiting there.
 */
function stoppedBecause(iteration: Attempt & Failed): string {
  const which = ticketReference(iteration.ticket);
  if (!handedBackFailure(iteration)) {
    const { failure } = iteration;
    const what =
      failure.tokensUsed === undefined
        ? `the run would not start on ${which}`
        : `the sandbox failed on ${which} after the agent had already run`;
    return `${what}: ${withoutTrailingStop(failure.reason)}. ${which} is still ${READY_FOR_AGENT_LABEL}; fix the setup and it will come round again.${salvagedBranchNote(failure.salvage)}`;
  }
  // A ticket that could not be handed back is the one thing here the developer
  // has to act on themselves: it is still eligible, so it will come round and
  // cost another morning until somebody relabels it. One that was already
  // closed needs nothing from them at all: an overlapping run finished it
  // first, and this one's failure is left exactly as it found the ticket.
  const { failure, handedBack } = iteration;
  const now = handedBackNow(which, handedBack);
  switch (failure.kind) {
    case "gave-up":
      return `the agent gave up on ${which}: ${withoutTrailingStop(failure.reason)}. ${now}`;
    case "handover-failed":
      return `${which} finished on ${workLocation(failure)}, but its work could not be handed over: ${withoutTrailingStop(failure.reason)}. ${now}`;
    case "uniform-files-touched":
      return `${which} finished, but ${uniformFilesTouchedPhrase(failure)}. ${now}`;
    case "model-refused":
      return `${which} was not worked, because ${withoutTrailingStop(modelProblem(iteration.ticket, failure).problem)}. ${now}`;
    case "conflicting-model-labels":
    case "unusable-model-label":
      return `${which} was not run, because ${withoutTrailingStop(modelProblem(iteration.ticket, failure).problem)}. ${now}`;
    case "unusable-size-label":
      return `${which} was not run, because ${withoutTrailingStop(sizeProblem(failure).problem)}. ${now}`;
    case "unsettled-mergeability":
      return `${which} was not run, because ${withoutTrailingStop(failure.reason)}. ${now}`;
  }
}

/**
 * Where one run's work ended up.
 *
 * A run that committed nothing left no branch behind either — the sandbox
 * keeps one only for commits — so there is nothing to name. A run that failed
 * never gets here: the summary says why it stopped instead.
 */
function landed(finished: Finished): string {
  if (finished.run.commits.length === 0) {
    return "the run left nothing behind";
  }
  const { run, handover } = finished;
  const where =
    handover === undefined
      ? run.branch
      : `${run.branch} (${handover.pullRequest})`;
  return `${commitCount(run)} on ${where}`;
}

/**
 * Why the gate refused, in the developer's terms: what was spent, against
 * what it was measured, which of the two windows said no, and whether
 * consumption alone did it or the run estimate tipped it over.
 */
function standDownReason(standDown: StandDown): string {
  const spent = `${tokens(standDown.tokensUsed)} of ${tokens(standDown.spendable)} tokens`;
  const estimate = `${tokens(standDown.estimateCharged)} tokens charged as the run estimate`;
  switch (standDown.reason) {
    case "weekly-reserve":
      return `spending more of the week would eat into the reserve (${spent} spendable this week)`;
    case "weekly-reserve-estimate":
      return `${spent} spendable this week, but the run estimate (plus any in-progress estimates) would eat into the reserve (${estimate})`;
    case "five-hour-window":
      return `the 5-hour window is spent (${spent})`;
    case "five-hour-window-estimate":
      return `the 5-hour window has ${spent} spent, but the run estimate (plus any in-progress estimates) would spend the rest (${estimate})`;
  }
}

function tokens(count: TokenCount): string {
  return count.toLocaleString("en-US");
}

/** How many commits the run left, said the way a person would say it. */
function commitCount(run: RunFinished): string {
  const count = run.commits.length;
  return count === 1 ? "1 commit" : `${count} commits`;
}
